# Black-box canonical acknowledgment convergence

Checked initialization and the older canonical replay ended with two different
Black Box function bodies. Both could update the requested entry, but neither
guaranteed a canonical operation identity to an Android replay caller.

The guarded forward migration loads only the Black Box function from verified
production ledger 20261222192232. It leaves the original initializer and the
Focus portion of that historical SQL outside this change. A database with the
matching deployed body takes the no-op path. A changed owner, ACL, signature or
unrecognized function body rejects the convergence. Checked psql
initialization includes this migration after the immutable initializer.

The sandbox exercised both reviewed preimages, checked first apply and exact
replay, rejected operation reuse and a malformed receipt, and verified that
legacy receipts can return their existing operation identity without updating
the receipt. A repeated apply left the function catalog tuple unchanged.
A separately injected ACL drift was rejected. The fixture rolled back all
test users and receipts. Sandbox 07d9a563-9bf6-46ae-b31d-8aca0bbc75eb was stopped.

Source SHA-256 ce0846cf22ef95ceefb16fd7e258249b8d1b2e9d283928b5d7bba6184da0a60f.
Synthetic fixture SHA-256 1f5cbf49d8d010642aa1742c92db103c9172e37049baeacd8717f1f182988f1f.
Verified current production function body MD5 cc5112444a1537fe1e0b0ce91903801f.

Existing environments should capture exact function DDL, owner, ACL and
comment before any selected apply. A pre-commit error rolls back. Restore only
that captured source-specific preimage if an environment upgraded from it
needs rollback. A database already matching production requires no function
rollback and should not be downgraded. Production ledger registration and
real-device acceptance were not performed by this check.
