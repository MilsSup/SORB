BEGIN;

-- Invitations identify an address without regard to letter case.
-- Stop before creating the index if existing accounts share that identity.
DO $$
BEGIN
    IF EXISTS (SELECT lower(email) FROM users GROUP BY lower(email) HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'Conflicting email identities in users. Reconcile account identities before migration.';
    END IF;
END $$;

CREATE UNIQUE INDEX users_email_insensitive_key ON users(lower(email));

COMMIT;
