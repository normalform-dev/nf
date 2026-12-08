-- Two identities for Normal Form. The reader may only read, which is the real guarantee behind a read-only source.
-- The writer may also change rows; the tests use it to check that readOnly alone refuses writes. Development passwords.
CREATE ROLE nf_reader LOGIN PASSWORD 'nf-reader-dev' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE nf_writer LOGIN PASSWORD 'nf-writer-dev' NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO nf_reader, nf_writer;
GRANT USAGE ON SCHEMA public TO nf_reader, nf_writer;
-- Tables the admin creates later (the seed) get these grants.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO nf_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nf_writer;
