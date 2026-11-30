variable "migration_name" {
  type    = string
  default = "demo"
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$", var.migration_name))
    error_message = "Use up to 20 lowercase letters, digits or hyphens, starting and ending with a letter or digit."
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

variable "vpc_cidr" {
  type    = string
  default = "10.60.0.0/16"
  validation {
    condition     = can(cidrnetmask(var.vpc_cidr)) && endswith(var.vpc_cidr, "/16")
    error_message = "Supply an IPv4 /16 for the emulated VPC."
  }
}

variable "availability_zone" {
  type    = string
  default = "us-east-1a"
  validation {
    condition     = can(regex("^us-east-1[a-z]$", var.availability_zone))
    error_message = "Supply an availability zone in the Floci lab region us-east-1."
  }
}

variable "visibility_timeout_seconds" {
  type    = number
  default = 120
}

variable "work_retention_seconds" {
  type    = number
  default = 86400
}

variable "plans_expiration_days" {
  type    = number
  default = 3
}

variable "tasks" {
  type = object({
    orchestrator = object({ image = string, cpu = number, memory = number })
    worker       = object({ image = string, cpu = number, memory = number })
  })
  default = {
    orchestrator = { image = "nosql-bridge-ecs-orchestrator:1.0.0", cpu = 512, memory = 1024 }
    worker       = { image = "nosql-bridge-ecs-worker:1.0.0", cpu = 512, memory = 1024 }
  }
}
