# Referral browsing

`GET /referrals/list` returns the latest 100 linked accounts by default.
Use `limit` (1–100) to choose a smaller page. The response keeps the
`referrals` array and includes `next_cursor` only when another page exists.
Send it back as `?cursor=…` with the same authenticated account and page size.
Emails stay masked. The overview totals and profile count come from the
linked accounts, not a stored counter. The backend does not require an
index migration to start; the additional compound index improves paging.

Older clients that do not read `next_cursor` show only the first page.
