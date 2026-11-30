variable "name" { type = string }
variable "region" { type = string }
variable "subnet_ids" { type = list(string) }
variable "security_group_id" { type = string }
variable "table_arn" { type = string }

variable "assign_public_ip" {
  type    = bool
  default = true
}

variable "runtime_endpoint" {
  type    = string
  default = null
}

variable "local_mongo_uri" {
  type    = string
  default = null
  validation {
    condition     = var.local_mongo_uri == null ? true : var.local_mongo_uri == "mongodb://mongodb:27017"
    error_message = "The local URI is reserved for the unauthenticated Compose fixture."
  }
}

variable "mongo_secret_arn" {
  type    = string
  default = null
}

variable "plans_bucket_name" { type = string }

variable "allow_destroy_with_artifacts" {
  type    = bool
  default = false
}

variable "visibility_timeout_seconds" {
  type    = number
  default = 120
  validation {
    condition     = floor(var.visibility_timeout_seconds) == var.visibility_timeout_seconds && var.visibility_timeout_seconds >= 30 && var.visibility_timeout_seconds <= 43200
    error_message = "Use an integer visibility timeout between 30 and 43200 seconds."
  }
}

variable "work_retention_seconds" {
  type    = number
  default = 86400
  validation {
    condition     = floor(var.work_retention_seconds) == var.work_retention_seconds && var.work_retention_seconds >= 60 && var.work_retention_seconds <= 1209600
    error_message = "Use an integer message retention between 60 and 1209600 seconds."
  }
}

variable "plans_expiration_days" {
  type    = number
  default = 3
  validation {
    condition     = floor(var.plans_expiration_days) == var.plans_expiration_days && var.plans_expiration_days >= 1
    error_message = "Use a positive integer number of days."
  }
}

variable "tasks" {
  type = object({
    orchestrator = object({ image = string, cpu = number, memory = number })
    worker       = object({ image = string, cpu = number, memory = number })
  })

  validation {
    condition = alltrue([
      for task in [var.tasks.orchestrator, var.tasks.worker] :
      can(regex("(@sha256:[a-f0-9]{64}|:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$", task.image)) &&
      !endswith(task.image, ":latest") &&
      contains(lookup({
        "256"   = [512, 1024, 2048]
        "512"   = [1024, 2048, 3072, 4096]
        "1024"  = range(2048, 8193, 1024)
        "2048"  = range(4096, 16385, 1024)
        "4096"  = range(8192, 30721, 1024)
        "8192"  = range(16384, 61441, 4096)
        "16384" = range(32768, 122881, 8192)
      }, tostring(task.cpu), []), task.memory)
    ])
    error_message = "Use a versioned image and a supported Linux Fargate CPU/memory pair."
  }
}
