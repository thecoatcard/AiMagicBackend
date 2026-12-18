# Support sessions

New browser grants bind to an active owner browser installation or a live
legacy owner session. On each support request the server checks both current
accounts and that the owner binding and support-tab receipt are still active.

The older direct impersonation endpoint keeps its response shape and one-hour
maximum, but now issues the same kind of revocable, read-only support token.
Use it as a bearer credential, never in a URL. Previously issued unbound
tokens cannot read records after this change; start a new support session.
A native v2 installation cannot be used as a Web support binding.
