terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

variable "table_name" { type = string }

variable "partition_key" {
  type = object({ name = string, type = string })
  validation {
    condition     = contains(["S", "N", "B"], var.partition_key.type) && length(trimspace(var.partition_key.name)) > 0
    error_message = "Provide a nonempty partition key name and an S, N or B key type."
  }
}

variable "sort_key" {
  type    = object({ name = string, type = string })
  default = null
  validation {
    condition = var.sort_key == null ? true : (
      contains(["S", "N", "B"], var.sort_key.type) &&
      length(trimspace(var.sort_key.name)) > 0 &&
      var.sort_key.name != var.partition_key.name
    )
    error_message = "The sort key needs a distinct name and an S, N or B key type."
  }
}

variable "deletion_protection_enabled" {
  type    = bool
  default = null
}

resource "aws_dynamodb_table" "this" {
  name                        = var.table_name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = var.partition_key.name
  range_key                   = var.sort_key == null ? null : var.sort_key.name
  deletion_protection_enabled = var.deletion_protection_enabled

  dynamic "attribute" {
    for_each = concat([var.partition_key], var.sort_key[*])
    content {
      name = attribute.value.name
      type = attribute.value.type
    }
  }
}

output "table_name" { value = aws_dynamodb_table.this.name }
output "table_arn" { value = aws_dynamodb_table.this.arn }
