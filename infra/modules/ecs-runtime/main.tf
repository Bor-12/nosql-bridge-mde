terraform {
  required_providers {
    aws   = { source = "hashicorp/aws" }
    local = { source = "hashicorp/local" }
  }
}

locals {
  tasks = tomap(var.tasks)

  environment = merge({
    BRIDGE_AWS_REGION                 = var.region
    BRIDGE_SQS_QUEUE_URL              = var.runtime_endpoint == null ? aws_sqs_queue.work.url : "${var.runtime_endpoint}/${split(":", aws_sqs_queue.work.arn)[4]}/${aws_sqs_queue.work.name}"
    BRIDGE_VISIBILITY_TIMEOUT_SECONDS = tostring(var.visibility_timeout_seconds)
    }, var.runtime_endpoint == null ? {} : {
    AWS_ENDPOINT_URL_S3 = var.runtime_endpoint
    SPRING_APPLICATION_JSON = jsonencode({
      bridge = {
        sqs      = { endpoint = var.runtime_endpoint }
        dynamodb = { endpoint = var.runtime_endpoint }
      }
    })
    }, var.local_mongo_uri == null ? {} : {
    BRIDGE_MONGODB_URI = var.local_mongo_uri
  })
}

resource "aws_sqs_queue" "work" {
  name                       = "${var.name}-work"
  sqs_managed_sse_enabled    = true
  receive_wait_time_seconds  = 20
  visibility_timeout_seconds = var.visibility_timeout_seconds
  message_retention_seconds  = var.work_retention_seconds
}

resource "aws_ecr_repository" "runtime" {
  for_each             = local.tasks
  name                 = "${var.name}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = var.allow_destroy_with_artifacts
}

resource "aws_cloudwatch_log_group" "runtime" {
  for_each          = local.tasks
  name              = "/ecs/${var.name}/${each.key}"
  retention_in_days = 7
}

resource "aws_ecs_cluster" "this" {
  name = var.name
}

resource "aws_ecs_task_definition" "runtime" {
  for_each                 = local.tasks
  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = aws_iam_role.task[each.key].arn

  container_definitions = jsonencode([{
    name      = each.key
    image     = each.value.image
    essential = true
    environment = [for name, value in merge(local.environment, each.key == "orchestrator" ? {
      BRIDGE_PLANS_BUCKET = aws_s3_bucket.plans.bucket
    } : {}) : { name = name, value = value }]
    secrets = var.mongo_secret_arn == null ? [] : [{
      name      = "BRIDGE_MONGODB_URI"
      valueFrom = var.mongo_secret_arn
    }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.runtime[each.key].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ecs"
      }
    }
  }])

  lifecycle {
    precondition {
      condition = var.runtime_endpoint == null ? (
        var.mongo_secret_arn != null && var.local_mongo_uri == null
        ) : (
        var.mongo_secret_arn == null && var.local_mongo_uri != null
      )
      error_message = "Supply an external MongoDB secret in AWS or the Compose fixture URI in Floci."
    }
  }
}

resource "aws_ecs_service" "workers" {
  name             = "${var.name}-workers"
  cluster          = aws_ecs_cluster.this.arn
  task_definition  = aws_ecs_task_definition.runtime["worker"].arn
  launch_type      = "FARGATE"
  platform_version = "1.4.0"
  desired_count    = 0

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.security_group_id]
    assign_public_ip = var.assign_public_ip
  }

  lifecycle {
    ignore_changes = [desired_count]
  }
}
