-- ClickSaver 0010: Facebook, LinkedIn and X sign-in. Safe to run more than once. Run after Part 13.
-- X signs in with PKCE: a one-time secret kept on the server while the person signs in.
alter table public.oauth_states add column if not exists code_verifier text;
alter table public.oauth_states drop constraint if exists oauth_states_code_verifier_len;
alter table public.oauth_states add constraint oauth_states_code_verifier_len check (code_verifier is null or char_length(code_verifier) between 43 and 200);
