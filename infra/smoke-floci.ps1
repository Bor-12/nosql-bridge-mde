#Requires -Version 7.3
param(
    [Parameter(Mandatory)][string] $Plan,
    [string] $Terraform = 'terraform'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

# The caller runs this in its own process. Only the local emulator is reachable.
$env:AWS_ACCESS_KEY_ID = '000000000000'
$env:AWS_SECRET_ACCESS_KEY = 'floci-test-only'
$env:AWS_EC2_METADATA_DISABLED = 'true'
$env:AWS_CONFIG_FILE = Join-Path $PSScriptRoot '.unused-aws-config'
$env:AWS_SHARED_CREDENTIALS_FILE = Join-Path $PSScriptRoot '.unused-aws-credentials'
$env:AWS_PROFILE = $null
$env:AWS_DEFAULT_PROFILE = $null
$env:AWS_SESSION_TOKEN = $null
$env:AWS_SECURITY_TOKEN = $null

function Invoke-Floci {
    $result = aws --endpoint-url http://127.0.0.1:4566 --region us-east-1 --no-cli-pager --output json @args
    if ($result) { $result | ConvertFrom-Json }
}

function Wait-For([string] $Activity, [scriptblock] $Condition) {
    $deadline = [DateTime]::UtcNow.AddMinutes(3)
    do {
        if (& $Condition) { return }
        Start-Sleep -Seconds 2
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out waiting for $Activity."
}

function Get-BridgeEvents([string] $Group, [string] $Prefix, [string] $Type) {
    $logs = Invoke-Floci logs filter-log-events --log-group-name $Group --log-stream-name-prefix $Prefix --start-time $startedAt
    foreach ($event in $logs.events) {
        if ($event.message -match '^BRIDGE_EVENT (.+)$') {
            $data = $Matches[1] | ConvertFrom-Json
            if ($data.type -eq $Type) { $data }
        }
    }
}

$planPath = (Resolve-Path -LiteralPath $Plan).Path
$planData = Get-Content -Raw -LiteralPath $planPath | ConvertFrom-Json
if ($planData.source.config.database -ne 'bridge_small' -or $planData.source.config.collection -ne 'products') {
    throw 'The smoke test expects bridge_small.products as the migration source.'
}
$runtimeRoot = Join-Path $PSScriptRoot 'environments/local'
$runtime = & $Terraform "-chdir=$runtimeRoot" output -json runtime | ConvertFrom-Json
$network = & $Terraform "-chdir=$runtimeRoot" output -json network_configuration
$table = & $Terraform "-chdir=$runtimeRoot" output -raw table_name
if ($table -ne 'Products') { throw 'The smoke test expects the Products table from examples/migration.brg.' }

$cluster = $runtime.cluster_arn
$service = $runtime.worker_service_name
$worker = (Invoke-Floci ecs describe-services --cluster $cluster --services $service).services[0]
if ($worker.desiredCount -ne 0 -or $worker.runningCount -ne 0) {
    throw 'Start with the dedicated smoke-test service at zero.'
}

$queue = "http://127.0.0.1:4566/000000000000/$($runtime.queue_url.Split('/')[-1])"
$attributes = (Invoke-Floci sqs get-queue-attributes --queue-url $queue --attribute-names All).Attributes
if ($attributes.SqsManagedSseEnabled -ne 'true' -or $attributes.ReceiveMessageWaitTimeSeconds -ne '20') {
    throw 'Expected a standard queue with SSE-SQS and 20 seconds of long polling.'
}
foreach ($attribute in 'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed') {
    if ([int]$attributes.$attribute -ne 0) { throw 'Start the smoke test with an empty dedicated queue.' }
}

$smallCount = 12
& (Join-Path $PSScriptRoot '../examples/data/load-products.ps1') -Dataset small

$runId = [guid]::NewGuid().ToString('N')
$key = "plans/$runId.json"
$overridesPath = New-TemporaryFile
$networkPath = New-TemporaryFile
$itemKeyPath = New-TemporaryFile
$taskArn = $null
$scaleAttempted = $false
$startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

try {
    $network | Set-Content -LiteralPath $networkPath.FullName -Encoding utf8
    @{ containerOverrides = @(@{
        name = 'orchestrator'
        environment = @(
            @{ name = 'BRIDGE_PLAN_KEY'; value = $key }
            @{ name = 'BRIDGE_RECORDS_PER_PARTITION'; value = '1' }
        )
    }) } | ConvertTo-Json -Depth 6 -Compress | Set-Content -LiteralPath $overridesPath.FullName -Encoding utf8

    Invoke-Floci s3api put-object --bucket $runtime.plans_bucket --key $key --body $planPath | Out-Null

    $scaleAttempted = $true
    Invoke-Floci ecs update-service --cluster $cluster --service $service --desired-count 1 | Out-Null
    Wait-For 'one ECS Worker' {
        $status = (Invoke-Floci ecs describe-services --cluster $cluster --services $service).services[0]
        $status.desiredCount -eq 1 -and $status.runningCount -eq 1 -and $status.pendingCount -eq 0
    }

    $launch = Invoke-Floci ecs run-task --cluster $cluster --task-definition $runtime.orchestrator_task_definition_arn `
        --launch-type FARGATE --platform-version 1.4.0 --count 1 --client-token $runId `
        --network-configuration "file://$($networkPath.FullName)" --overrides "file://$($overridesPath.FullName)"
    if ($launch.failures.Count -or $launch.tasks.Count -ne 1) {
        throw "RunTask failed: $($launch.failures | ConvertTo-Json -Compress)"
    }
    $taskArn = $launch.tasks[0].taskArn
    $taskId = $taskArn.Split('/')[-1]
    Wait-For 'Orchestrator exit' {
        (Invoke-Floci ecs describe-tasks --cluster $cluster --tasks $taskArn).tasks[0].lastStatus -eq 'STOPPED'
    }
    $task = (Invoke-Floci ecs describe-tasks --cluster $cluster --tasks $taskArn).tasks[0]
    if ($null -eq $task.containers[0].exitCode -or $task.containers[0].exitCode -ne 0) {
        $logs = Invoke-Floci logs filter-log-events --log-group-name $runtime.log_groups.orchestrator --log-stream-name-prefix "ecs/orchestrator/$taskId"
        $logs.events | ForEach-Object { Write-Host $_.message }
        throw "Orchestrator failed: $($task.stoppedReason) $($task.containers[0].reason)"
    }

    Wait-For "$smallCount published units and distinct ACK events" {
        $published = Get-BridgeEvents $runtime.log_groups.orchestrator "ecs/orchestrator/$taskId" 'PUBLISHED' | Select-Object -Last 1
        if (!$published) { return $false }
        if ($published.publishedWorkUnits -ne $smallCount) { throw "Expected $smallCount partitions, saw $($published.publishedWorkUnits)." }
        $acknowledged = @(Get-BridgeEvents $runtime.log_groups.worker 'ecs/worker/' 'ACKNOWLEDGED' |
            Where-Object migrationId -eq $published.migrationId | Select-Object -ExpandProperty workUnitId -Unique)
        $acknowledged.Count -eq $smallCount
    }
    foreach ($n in 1..$smallCount) {
        @{ id = @{ S = "floci-demo-$n" } } | ConvertTo-Json -Compress | Set-Content -LiteralPath $itemKeyPath.FullName -Encoding utf8
        $item = (Invoke-Floci dynamodb get-item --table-name $table --consistent-read --key "file://$($itemKeyPath.FullName)").Item
        if ($item.name.S -ne "Product $n" -or [decimal]$item.price.N -ne ($n + 0.5) -or [int]$item.stock.N -ne ($n * 2)) {
            throw "Unexpected DynamoDB item for floci-demo-$n."
        }
    }
}
finally {
    try {
        if ($scaleAttempted) {
            Invoke-Floci ecs update-service --cluster $cluster --service $service --desired-count 0 | Out-Null
            Wait-For 'zero ECS Workers' {
                $status = (Invoke-Floci ecs describe-services --cluster $cluster --services $service).services[0]
                $status.desiredCount -eq 0 -and $status.runningCount -eq 0 -and $status.pendingCount -eq 0
            }
        }
    }
    finally {
        try {
            if ($taskArn -and (Invoke-Floci ecs describe-tasks --cluster $cluster --tasks $taskArn).tasks[0].lastStatus -ne 'STOPPED') {
                Invoke-Floci ecs stop-task --cluster $cluster --task $taskArn --reason 'Local smoke test cleanup' | Out-Null
                Wait-For 'Orchestrator cleanup' {
                    (Invoke-Floci ecs describe-tasks --cluster $cluster --tasks $taskArn).tasks[0].lastStatus -eq 'STOPPED'
                }
            }
        }
        finally {
            Remove-Item -LiteralPath $overridesPath.FullName, $networkPath.FullName, $itemKeyPath.FullName
        }
    }
}
Write-Host "Verified ECS Fargate/awsvpc, S3 plan download, $smallCount SQS ACKs, $smallCount transformed items and worker scaling 0 -> 1 -> 0."
