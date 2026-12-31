variable "region" {
  description = "AWS region. Use the same one as AtlasWatch."
  type        = string
  default     = "eu-central-1"
}

variable "site_domain" {
  description = "Hostname visitors use, such as relay.example.com."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9.-]+\\.[a-z]{2,}$", var.site_domain))
    error_message = "Give only the hostname, without https:// or a path."
  }
}

variable "alert_email" {
  description = "Where alarms go."
  type        = string
  sensitive   = true
}

variable "instance_type" {
  description = "Server type."
  type        = string
  default     = "t3.small"
}

variable "create_github_sign_in" {
  description = "Set to true if AtlasWatch's setup is not in the same AWS account."
  type        = bool
  default     = false
}
