#!/usr/bin/env bash
# Removes everything deploy.sh created.
set -uo pipefail

NAME=lambda-lease-e2e
REGION=${AWS_REGION:-us-east-1}
export AWS_DEFAULT_REGION=$REGION

# Everything below creates or deletes resources, so the account has to be named explicitly.
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
if [ "${E2E_ACCOUNT:-}" != "$ACCOUNT" ]; then
  echo "These credentials point to AWS account $ACCOUNT, region $REGION."
  echo "This script deletes the tables, role, functions and log groups named $NAME-*."
  echo "If that is the account you mean, run again with E2E_ACCOUNT=$ACCOUNT"
  exit 1
fi

for fn in "$NAME-node22" "$NAME-node24" "$NAME-short"; do
  aws lambda delete-function --function-name "$fn" >/dev/null 2>&1 && echo "deleted function $fn"
  aws logs delete-log-group --log-group-name "/aws/lambda/$fn" 2>/dev/null && echo "deleted logs of $fn"
done
for table in "$NAME-leases" "$NAME-state"; do
  aws dynamodb delete-table --table-name "$table" >/dev/null 2>&1 && echo "deleted table $table"
done
aws iam delete-role-policy --role-name "$NAME" --policy-name tables 2>/dev/null
aws iam detach-role-policy --role-name "$NAME" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole 2>/dev/null
aws iam delete-role --role-name "$NAME" 2>/dev/null && echo "deleted role $NAME"
