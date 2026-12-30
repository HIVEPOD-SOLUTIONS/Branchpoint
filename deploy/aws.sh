#!/usr/bin/env bash
# One EC2 instance for virtax and Branchpoint. Run it in AWS CloudShell, or wherever the AWS CLI is signed in:
#
#   bash deploy/aws.sh                       an m7i.xlarge with nested virtualization: 4 vCPU, 16 GiB, about $0.20/h,
#                                            which fits the 5-vCPU quota a new account starts with
#   TYPE=c5n.metal bash deploy/aws.sh        bare metal, the kind virtax's AWS guide supports (needs a 72-vCPU quota)
#
# Nested virtualization on EC2 is Intel-only (M7i, C7i, R7i, M8i, C8i, R8i and their variants), turned on at launch.
# virtax's AWS guide tests metal only; its nightly tests run on nested Intel VMs on Google Cloud, the same mechanism.
#
# Settings: REGION (else AWS_REGION, as CloudShell sets it, else the CLI's, else eu-west-1), TYPE (m7i.xlarge), DISK in GiB (200), NAME (branchpoint),
# UBUNTU (26.04: its AWS kernel 7.0 has what virtax needs). The key pair NAME is made if missing, saved to
# ~/.ssh/NAME.pem. The API port, 7400, stays closed: run bp on the instance, or through ssh -L.
set -euo pipefail
region=${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}}
region=${region:-eu-west-1}
type=${TYPE:-m7i.xlarge}
disk=${DISK:-200}
name=${NAME:-branchpoint}
release=${UBUNTU:-26.04}
aws_() { aws --region "$region" "$@"; }

if [[ "$type" == *.metal* ]]; then nested=(); kind="bare metal"; else nested=(--cpu-options NestedVirtualization=enabled); kind="nested virtualization"; fi
# The CLI learned nested virtualization in 2.33.21: an older one refuses the option as unknown.
cli=$(aws --version 2>&1 | sed -n 's|^aws-cli/\([0-9.]*\).*|\1|p')
if [ "$kind" = "nested virtualization" ] && [ "$(printf '%s\n' 2.33.21 "$cli" | sort -V | head -1)" != 2.33.21 ]; then
  echo "AWS CLI $cli does not know nested virtualization yet (2.33.21 does): update it, or run this in AWS CloudShell" >&2
  echo "  https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html" >&2
  exit 1
fi
if ! aws_ sts get-caller-identity >/dev/null 2>&1; then
  echo "the AWS CLI is not signed in: run aws configure (or aws sso login), or run this in AWS CloudShell" >&2
  exit 1
fi

read -r arch vcpus < <(aws_ ec2 describe-instance-types --instance-types "$type" \
  --query 'InstanceTypes[0].[ProcessorInfo.SupportedArchitectures[0], VCpuInfo.DefaultVCpus]' --output text)
case "$arch" in
  x86_64) ami_arch=amd64 ;;
  arm64) ami_arch=arm64 ;;
  *) echo "$type: architecture $arch is not one virtax runs on" >&2; exit 1 ;;
esac
echo "making $name: $type ($vcpus vCPU, $arch, $kind) in $region"

# A new account may run 5 vCPUs of standard instances: say what to ask for rather than fail at launch.
quota=$(aws_ service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --query 'Quota.Value' --output text 2>/dev/null || echo unknown)
if [ "$quota" != unknown ] && [ "${quota%.*}" -lt "$vcpus" ]; then
  echo "your quota of on-demand standard vCPUs in $region is ${quota%.*}, and $type needs $vcpus. Ask for more (it is reviewed, and may take a while):" >&2
  echo "  aws --region $region service-quotas request-service-quota-increase --service-code ec2 --quota-code L-1216C47A --desired-value $vcpus" >&2
  echo "or use a type that fits, such as the default m7i.xlarge (4 vCPU)." >&2
  exit 1
fi

ami=$(aws_ ssm get-parameter --name "/aws/service/canonical/ubuntu/server/$release/stable/current/$ami_arch/hvm/ebs-gp3/ami-id" --query 'Parameter.Value' --output text)
root=$(aws_ ec2 describe-images --image-ids "$ami" --query 'Images[0].RootDeviceName' --output text)
echo "image: Ubuntu $release $ami_arch, $ami"

key_file="$HOME/.ssh/$name.pem"
if ! aws_ ec2 describe-key-pairs --key-names "$name" >/dev/null 2>&1; then
  mkdir -p "$HOME/.ssh"
  aws_ ec2 create-key-pair --key-name "$name" --key-type ed25519 --query 'KeyMaterial' --output text > "$key_file"
  chmod 600 "$key_file"
  echo "key pair $name made, saved to $key_file"
fi

# ssh from where this runs, and from EC2 Instance Connect (the console's Connect button, which needs no key); hosts
# take 80 and 443 (every database is <name>.<domain>:443); public ports are 30000-32767, TCP and UDP.
vpc=$(aws_ ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
group=$(aws_ ec2 describe-security-groups --filters "Name=group-name,Values=$name" "Name=vpc-id,Values=$vpc" --query 'SecurityGroups[0].GroupId' --output text)
if [ "$group" = None ]; then
  group=$(aws_ ec2 create-security-group --group-name "$name" --description "virtax for Branchpoint" --vpc-id "$vpc" --query 'GroupId' --output text)
  me=$(curl -fsS https://checkip.amazonaws.com)
  aws_ ec2 authorize-security-group-ingress --group-id "$group" --protocol tcp --port 22 --cidr "$me/32" >/dev/null
  connect=$(aws_ ec2 describe-managed-prefix-lists --filters "Name=prefix-list-name,Values=com.amazonaws.$region.ec2-instance-connect" \
    --query 'PrefixLists[0].PrefixListId' --output text)
  if [ "$connect" != None ]; then
    aws_ ec2 authorize-security-group-ingress --group-id "$group" \
      --ip-permissions "IpProtocol=tcp,FromPort=22,ToPort=22,PrefixListIds=[{PrefixListId=$connect}]" >/dev/null
  fi
  for rule in tcp:80 tcp:443 tcp:30000-32767 udp:30000-32767; do
    aws_ ec2 authorize-security-group-ingress --group-id "$group" --protocol "${rule%%:*}" --port "${rule#*:}" --cidr 0.0.0.0/0 >/dev/null
  done
  echo "security group $group: ssh from $me and from EC2 Instance Connect, 80, 443 and 30000-32767 from anywhere"
fi

instance=$(aws_ ec2 run-instances --image-id "$ami" --instance-type "$type" --key-name "$name" --security-group-ids "$group" \
  ${nested[@]+"${nested[@]}"} \
  --block-device-mappings "[{\"DeviceName\":\"$root\",\"Ebs\":{\"VolumeSize\":$disk,\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}}]" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$name}]" \
  --query 'Instances[0].InstanceId' --output text)
echo "instance $instance launched; waiting until it runs"
aws_ ec2 wait instance-running --instance-ids "$instance"
# Machines' packets leave with addresses the instance does not own: the counterpart of the IP forwarding virtax's
# GCP guide turns on.
aws_ ec2 modify-instance-attribute --instance-id "$instance" --no-source-dest-check
ip=$(aws_ ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)

echo
echo "made: $name, $instance, at $ip"
if [ "$kind" = "bare metal" ]; then echo "  a metal instance can take 20 minutes after it runs before ssh answers"; fi
echo "  ssh:     ssh -i $key_file ubuntu@$ip   (from here), or the console: EC2 > Instances > $name > Connect"
echo "  domain:  ${ip//./-}.sslip.io resolves every name under it to $ip, with no DNS to set up"
echo "  page:    ssh -i $key_file -L 9187:127.0.0.1:9187 ubuntu@$ip   then http://127.0.0.1:9187/"
echo "  stop it when you are done, so it costs nothing but its disk:"
echo "           aws --region $region ec2 stop-instances --instance-ids $instance"
echo "  the public address changes when it starts again: run this script's describe step, or attach an Elastic IP"
