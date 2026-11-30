output "cluster_arn" { value = aws_ecs_cluster.this.arn }
output "worker_service_name" { value = aws_ecs_service.workers.name }
output "orchestrator_task_definition_arn" { value = aws_ecs_task_definition.runtime["orchestrator"].arn }
output "worker_task_definition_arn" { value = aws_ecs_task_definition.runtime["worker"].arn }
output "queue_url" { value = aws_sqs_queue.work.url }
output "queue_arn" { value = aws_sqs_queue.work.arn }
output "plans_bucket" { value = aws_s3_bucket.plans.bucket }
output "plan_prefix" { value = "plans/" }
output "repositories" { value = { for name, repository in aws_ecr_repository.runtime : name => repository.repository_url } }
output "log_groups" { value = { for name, group in aws_cloudwatch_log_group.runtime : name => group.name } }
