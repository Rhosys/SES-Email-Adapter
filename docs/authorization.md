# Authorization

Rules for how email-catcher code checks permissions with Authress. They apply to every API route.

## One Authress call per request

`authorizeUser` (`checkAccess`) and `getUserResources` are both Authress calls. Never make both for
the same request: that is a double Authress call, which doubles the latency of the request and the
Authress cost.

- **A single resource** (get, update, delete one thing): the authorization middleware runs one
  `authorizeUser` on that resource's URI. The handler does not call Authress again.
- **A listing** (every account the user can read): the handler makes one `getUserResources` call with
  the permission and the collection URI, then keeps only the items the returned resources cover.
  That call is the authorization check; it is never preceded by an `authorizeUser` on the
  collection.
- **Results can be patterns.** `getUserResources` returns explicit resources, wildcard patterns
  (`accounts/*`) and parents of the queried resources (`*`). Match every item against all of them;
  never read a result as an id.
- **Page to the end.** A `getUserResources` result is paginated; read every page before filtering.
