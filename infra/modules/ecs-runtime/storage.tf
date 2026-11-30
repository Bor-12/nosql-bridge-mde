resource "aws_s3_bucket" "plans" {
  bucket        = var.plans_bucket_name
  force_destroy = var.allow_destroy_with_artifacts
}

resource "aws_s3_bucket_public_access_block" "plans" {
  bucket                  = aws_s3_bucket.plans.id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "plans" {
  bucket = aws_s3_bucket.plans.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "plans" {
  bucket = aws_s3_bucket.plans.id
  rule {
    id     = "expire-migration-plans"
    status = "Enabled"
    filter {
      prefix = "plans/"
    }
    expiration {
      days = var.plans_expiration_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_policy" "plans" {
  bucket = aws_s3_bucket.plans.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid       = "AllowOrchestratorToReadPlans"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.task["orchestrator"].arn }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.plans.arn}/plans/*"
      }
      ], var.runtime_endpoint == null ? [{
        Sid       = "DenyUnencryptedTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.plans.arn, "${aws_s3_bucket.plans.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }] : [])
  })
}
