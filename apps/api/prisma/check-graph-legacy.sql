-- Run against an isolated backup at migration 11. Output counts only.
BEGIN TRANSACTION READ ONLY;
WITH inspected AS (
  SELECT g.*, s.tenant_id AS owner, s.active, s.graph_user_id,
         t.m365_tenant_id, t.status,
         count(*) OVER (PARTITION BY g.subscription_id) AS copies,
         count(*) OVER (PARTITION BY t.m365_tenant_id, lower(s.graph_user_id)) AS mailbox_copies
  FROM graph_subscriptions g
  LEFT JOIN salespersons s ON s.id = g.salesperson_id
  LEFT JOIN tenants t ON t.id = g.tenant_id
)
SELECT count(*) AS quarantine_all,
       count(*) FILTER (WHERE nullif(trim(client_state),'') IS NULL) AS missing_secret,
       count(*) FILTER (WHERE owner IS DISTINCT FROM tenant_id) AS wrong_owner,
       count(*) FILTER (WHERE resource IS DISTINCT FROM ('users/' || graph_user_id || '/events')) AS ambiguous,
       count(*) FILTER (WHERE expiration_utc <= now()) AS expired,
       count(*) FILTER (WHERE copies > 1 OR mailbox_copies > 1) AS duplicates,
       count(*) FILTER (WHERE NOT active OR status <> 'active' OR m365_tenant_id IS NULL) AS disconnected
FROM inspected;
SELECT count(*) AS legacy_jobs, count(*) FILTER (WHERE raw_notification IS NOT NULL) AS sensitive_rows
FROM webhook_jobs;
ROLLBACK;
