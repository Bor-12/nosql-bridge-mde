variable "deployment_file" {
  type = string
}

resource "local_file" "deployment" {
  filename        = var.deployment_file
  file_permission = "0644"
  content = jsonencode({
    version                    = 1
    environment                = var.runtime_endpoint == null ? "aws" : "floci"
    region                     = var.region
    accountId                  = split(":", var.table_arn)[4]
    clusterArn                 = aws_ecs_cluster.this.arn
    workerService              = aws_ecs_service.workers.name
    workerTaskDefinition       = aws_ecs_task_definition.runtime["worker"].arn
    orchestratorTaskDefinition = aws_ecs_task_definition.runtime["orchestrator"].arn
    platformVersion            = aws_ecs_service.workers.platform_version
    network = {
      subnets        = var.subnet_ids
      securityGroups = [var.security_group_id]
      assignPublicIp = var.assign_public_ip ? "ENABLED" : "DISABLED"
    }
    plansBucket = aws_s3_bucket.plans.bucket
    queueArn    = aws_sqs_queue.work.arn
    queueUrl    = aws_sqs_queue.work.url
    tableArn    = var.table_arn
    tableName   = split("/", var.table_arn)[1]
    logGroups   = { for role, group in aws_cloudwatch_log_group.runtime : role => group.name }
  })
}
