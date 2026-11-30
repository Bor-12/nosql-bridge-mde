terraform {
  required_version = "= 1.17.1"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.22.0"
    }
    local = {
      source  = "hashicorp/local"
      version = "= 2.9.1"
    }
  }
  backend "local" {
    path = "runtime.tfstate"
  }
}

provider "aws" {
  region                  = "us-east-1"
  access_key              = "000000000000"
  secret_key              = "floci-test-only"
  allowed_account_ids     = ["000000000000"]
  skip_metadata_api_check = true
  s3_use_path_style       = true
  use_fips_endpoint       = false
  use_dualstack_endpoint  = false

  endpoints {
    cloudwatchlogs = "http://127.0.0.1:4566"
    dynamodb       = "http://127.0.0.1:4566"
    ec2            = "http://127.0.0.1:4566"
    ecr            = "http://127.0.0.1:4566"
    ecs            = "http://127.0.0.1:4566"
    iam            = "http://127.0.0.1:4566"
    s3             = "http://127.0.0.1:4566"
    sqs            = "http://127.0.0.1:4566"
    sts            = "http://127.0.0.1:4566"
  }

  default_tags {
    tags = {
      Project     = "NoSQLBridgeMDE"
      Environment = "local"
      ManagedBy   = "Terraform"
    }
  }
}

locals {
  name = "nosql-bridge-local-${var.migration_name}"
}

module "network" {
  source            = "../../modules/network"
  name              = local.name
  vpc_cidr          = var.vpc_cidr
  availability_zone = var.availability_zone
  mongo_cidr        = cidrsubnet(var.vpc_cidr, 8, 2)
}

module "table" {
  source        = "../../modules/experiment-table"
  table_name    = var.table_name
  partition_key = var.partition_key
  sort_key      = var.sort_key
}

module "runtime" {
  source          = "../../modules/ecs-runtime"
  deployment_file = "${path.module}/brg-ecs-deployment.json"

  name              = local.name
  region            = "us-east-1"
  subnet_ids        = module.network.subnet_ids
  security_group_id = module.network.task_security_group_id
  table_arn         = module.table.table_arn
  assign_public_ip  = false
  runtime_endpoint  = "http://floci:4566"
  local_mongo_uri   = "mongodb://mongodb:27017"

  plans_bucket_name            = "${local.name}-plans"
  allow_destroy_with_artifacts = true
  visibility_timeout_seconds   = var.visibility_timeout_seconds
  work_retention_seconds       = var.work_retention_seconds
  plans_expiration_days        = var.plans_expiration_days
  tasks                        = var.tasks
}

output "runtime" { value = module.runtime }
output "table_name" { value = module.table.table_name }
output "table_arn" { value = module.table.table_arn }
output "vpc_id" { value = module.network.vpc_id }
output "network_configuration" {
  value = {
    awsvpcConfiguration = {
      subnets        = module.network.subnet_ids
      securityGroups = [module.network.task_security_group_id]
      assignPublicIp = "DISABLED"
    }
  }
}
