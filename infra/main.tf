terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = { Project = "relay", ManagedBy = "terraform" }
  }
}

module "server" {
  source = "./modules/docker-host"

  name           = "relay"
  repository_url = "https://github.com/YohanK-10/Relay.git"
  site_domain    = var.site_domain
  health_path    = "/healthz"
  instance_type  = var.instance_type
  alert_email    = var.alert_email
}

# An AWS account has only one of these. AtlasWatch's setup normally creates it.
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_sign_in ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_sign_in ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

module "deploy" {
  source = "./modules/github-deploy"

  name                 = "relay"
  github_repository    = "YohanK-10/Relay"
  github_repository_id = "1517353730"
  github_subject       = "YohanK-10@208244459/Relay@1517353730"
  oidc_provider_arn    = one(concat(aws_iam_openid_connect_provider.github[*].arn, data.aws_iam_openid_connect_provider.github[*].arn))
  instance_arn         = module.server.instance_arn
  app_dir              = module.server.app_dir
}
