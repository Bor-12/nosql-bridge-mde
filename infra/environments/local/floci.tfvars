# Configuración reproducible del runtime local en Floci.
migration_name    = "demo"
vpc_cidr          = "10.60.0.0/16"
availability_zone = "us-east-1a"

# Esquema de destino de examples/migration.brg.
table_name    = "Products"
partition_key = { name = "id", type = "S" }
sort_key      = null

# Visibilidad y retención de SQS en segundos, caducidad de planes S3 en días.
visibility_timeout_seconds = 120
work_retention_seconds     = 86400
plans_expiration_days      = 3

tasks = {
  orchestrator = { image = "nosql-bridge-ecs-orchestrator:1.0.0", cpu = 512, memory = 1024 }
  worker       = { image = "nosql-bridge-ecs-worker:1.0.0", cpu = 512, memory = 1024 }
}
