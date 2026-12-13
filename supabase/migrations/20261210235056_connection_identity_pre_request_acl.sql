-- Keep the connection identity gate callable by PostgREST's authenticator only.
-- The pre-request hook runs under authenticator; exposing the SECURITY DEFINER
-- function through anon/authenticated/service_role creates an unrelated RPC entry
-- point and defeats the intended ACL boundary.
REVOKE ALL ON FUNCTION public.enforce_connection_identity_request() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enforce_connection_identity_request() TO authenticator;
