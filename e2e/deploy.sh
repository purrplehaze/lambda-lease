#!/usr/bin/env bash
# Creates the tables, role and functions for the end-to-end tests. Safe to run again: it updates what exists.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME=lambda-lease-e2e
REGION=${AWS_REGION:-us-east-1}
export AWS_DEFAULT_REGION=$REGION

# Everything below creates or deletes resources, so the account has to be named explicitly.
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
if [ "${E2E_ACCOUNT:-}" != "$ACCOUNT" ]; then
  echo "These credentials point to AWS account $ACCOUNT, region $REGION."
  echo "This script creates two DynamoDB tables, an IAM role and three Lambda functions named $NAME-*."
  echo "If that is the account you mean, run again with E2E_ACCOUNT=$ACCOUNT"
  exit 1
fi

pnpm build
BUNDLE=$(mktemp -d)
mkdir "$BUNDLE/lambda-lease"
cp dist/*.js "$BUNDLE/lambda-lease/"
cp e2e/handler.mjs e2e/using.mjs "$BUNDLE/"
echo '{ "type": "module" }' > "$BUNDLE/package.json"
(cd "$BUNDLE" && zip -qr bundle.zip .)

for table in "$NAME-leases" "$NAME-state"; do
  aws dynamodb describe-table --table-name "$table" >/dev/null 2>&1 || aws dynamodb create-table \
    --table-name "$table" --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=pk,AttributeType=S --key-schema AttributeName=pk,KeyType=HASH >/dev/null
  aws dynamodb wait table-exists --table-name "$table"
done
aws dynamodb update-time-to-live --table-name "$NAME-leases" \
  --time-to-live-specification Enabled=true,AttributeName=purgeAt >/dev/null 2>&1 || true

if ! aws iam get-role --role-name "$NAME" >/dev/null 2>&1; then
  aws iam create-role --role-name "$NAME" --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{ "Effect": "Allow", "Principal": { "Service": "lambda.amazonaws.com" }, "Action": "sts:AssumeRole" }]
  }' >/dev/null
  aws iam attach-role-policy --role-name "$NAME" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  sleep 10
fi
# The lease table gets UpdateItem only, which is all the library claims to need.
aws iam put-role-policy --role-name "$NAME" --policy-name tables --policy-document "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [
    { \"Effect\": \"Allow\", \"Action\": \"dynamodb:UpdateItem\",
      \"Resource\": \"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$NAME-leases\" },
    { \"Effect\": \"Allow\",
      \"Action\": [\"dynamodb:GetItem\", \"dynamodb:PutItem\", \"dynamodb:UpdateItem\", \"dynamodb:DeleteItem\"],
      \"Resource\": \"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$NAME-state\" }
  ]
}"

deploy() {
  local fn=$1 runtime=$2 timeout=$3
  if aws lambda get-function --function-name "$fn" >/dev/null 2>&1; then
    aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$BUNDLE/bundle.zip" >/dev/null
  else
    aws lambda create-function --function-name "$fn" --runtime "$runtime" --handler handler.handler \
      --role "arn:aws:iam::$ACCOUNT:role/$NAME" --timeout "$timeout" --memory-size 512 \
      --zip-file "fileb://$BUNDLE/bundle.zip" \
      --environment "Variables={LEASE_TABLE=$NAME-leases,STATE_TABLE=$NAME-state}" >/dev/null
  fi
  aws lambda wait function-updated --function-name "$fn"
  echo "deployed $fn ($runtime, ${timeout}s)"
}

deploy "$NAME-node22" nodejs22.x 60
deploy "$NAME-node24" nodejs24.x 60
deploy "$NAME-short" nodejs24.x 6
