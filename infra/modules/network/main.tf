terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

variable "name" { type = string }
variable "vpc_cidr" { type = string }
variable "availability_zone" { type = string }
variable "mongo_cidr" { type = string }

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = var.name }
}

resource "aws_subnet" "tasks" {
  vpc_id            = aws_vpc.this.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, 1)
  availability_zone = var.availability_zone
  tags              = { Name = "${var.name}-tasks" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = var.name }
}

resource "aws_route_table" "tasks" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${var.name}-tasks" }
}

resource "aws_route" "internet" {
  route_table_id         = aws_route_table.tasks.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "tasks" {
  subnet_id      = aws_subnet.tasks.id
  route_table_id = aws_route_table.tasks.id
}

resource "aws_security_group" "tasks" {
  name        = "${var.name}-tasks"
  description = "Outbound connections for migration tasks"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.tasks.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "mongo" {
  security_group_id = aws_security_group.tasks.id
  cidr_ipv4         = var.mongo_cidr
  ip_protocol       = "tcp"
  from_port         = 27017
  to_port           = 27017
}

output "vpc_id" { value = aws_vpc.this.id }
output "subnet_ids" { value = [aws_subnet.tasks.id] }
output "task_security_group_id" { value = aws_security_group.tasks.id }
