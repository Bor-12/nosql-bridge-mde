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
    path = "aws-runtime.tfstate"
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project     = "NoSQLBridgeMDE"
      Environment = "aws"
      ManagedBy   = "Terraform"
    }
  }
}

locals {
  name             = "nosql-bridge-aws-${var.migration_name}"
  assign_public_ip = true
}

module "network" {
  source            = "../../modules/network"
  name              = local.name
  vpc_cidr          = var.vpc_cidr
  availability_zone = var.availability_zone
  mongo_cidr        = cidrsubnet(var.vpc_cidr, 8, 2)
}

module "table" {
  source                      = "../../modules/experiment-table"
  table_name                  = var.table_name
  partition_key               = var.partition_key
  sort_key                    = var.sort_key
  deletion_protection_enabled = var.table_deletion_protection_enabled
}

module "runtime" {
  source          = "../../modules/ecs-runtime"
  deployment_file = "${path.module}/brg-ecs-deployment.json"

  name              = local.name
  region            = var.region
  subnet_ids        = module.network.subnet_ids
  security_group_id = module.network.task_security_group_id
  table_arn         = module.table.table_arn
  assign_public_ip  = local.assign_public_ip
  mongo_secret_arn  = var.mongo_secret_arn
  plans_bucket_name = "${local.name}-plans-${var.account_id}-${var.region}"
  tasks             = var.tasks

  allow_destroy_with_artifacts = var.allow_destroy_with_artifacts
}

output "runtime" { value = module.runtime }
output "table_name" { value = module.table.table_name }
output "table_arn" { value = module.table.table_arn }
output "vpc_id" { value = module.network.vpc_id }
output "task_security_group_id" { value = module.network.task_security_group_id }
output "mongo_subnet_cidr" { value = cidrsubnet(var.vpc_cidr, 8, 2) }
output "network_configuration" {
  value = {
    awsvpcConfiguration = {
      subnets        = module.network.subnet_ids
      securityGroups = [module.network.task_security_group_id]
      assignPublicIp = local.assign_public_ip ? "ENABLED" : "DISABLED"
    }
  }
}
