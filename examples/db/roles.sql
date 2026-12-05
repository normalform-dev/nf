-- Two identities for Normal Form. The reader may only read: it is the floor of read-only mode.
-- The writer is used only on the write path (propose, apply). Development passwords.
CREATE ROLE nf_reader LOGIN PASSWORD 'nf-reader-dev' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE nf_writer LOGIN PASSWORD 'nf-writer-dev' NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO nf_reader, nf_writer;
GRANT USAGE ON SCHEMA public TO nf_reader, nf_writer;
-- Tables the admin creates later (the seed) get these grants.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO nf_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nf_writer;
