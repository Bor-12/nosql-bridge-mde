variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id)) && var.account_id != "000000000000"
    error_message = "Supply the real AWS account ID selected for the experiment."
  }
}

variable "region" { type = string }
variable "availability_zone" { type = string }

variable "vpc_cidr" {
  type    = string
  default = "10.60.0.0/16"
  validation {
    condition     = can(cidrnetmask(var.vpc_cidr)) && can(cidrsubnet(var.vpc_cidr, 8, 2)) && endswith(var.vpc_cidr, "/16")
    error_message = "Supply an IPv4 /16 for the public task and the reserved private MongoDB /24 subnets."
  }
}

variable "migration_name" {
  type    = string
  default = "demo"
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,7}[a-z0-9])?$", var.migration_name))
    error_message = "Use up to nine lowercase letters, digits or hyphens, starting and ending with a letter or digit."
  }
}

variable "table_name" {
  type    = string
  default = "Products"
}

variable "partition_key" {
  type    = object({ name = string, type = string })
  default = { name = "id", type = "S" }
}

variable "sort_key" {
  type    = object({ name = string, type = string })
  default = null
}

variable "table_deletion_protection_enabled" {
  description = "Protect the DynamoDB table from accidental deletion in AWS."
  type        = bool
  default     = true
  nullable    = false
}

variable "mongo_secret_arn" {
  type     = string
  nullable = false
  validation {
    condition = (
      startswith(var.mongo_secret_arn, "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:") &&
      can(regex("^[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$", trimprefix(
        var.mongo_secret_arn, "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:"
      )))
    )
    error_message = "Supply the full ARN of a single Secrets Manager secret in this account and region, including its six-character suffix."
  }
}

variable "tasks" {
  type = object({
    orchestrator = object({ image = string, cpu = number, memory = number })
    worker       = object({ image = string, cpu = number, memory = number })
  })
  validation {
    condition = alltrue([
      for name, task in var.tasks :
      anytrue([
        for separator in [":", "@sha256:"] :
        startswith(task.image, "${var.account_id}.dkr.ecr.${var.region}.amazonaws.com/nosql-bridge-aws-${var.migration_name}/${name}${separator}")
      ])
    ])
    error_message = "Use an immutable image tag or a digest from each application repository in the selected ECR registry."
  }
}

variable "allow_destroy_with_artifacts" {
  type    = bool
  default = false
}
