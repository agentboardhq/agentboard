using Npgsql;

namespace AgentBoard.Api.Data;

public static class DatabasePermissions
{
    public static async Task GrantAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string runtimeRole)
    {
        if (string.IsNullOrWhiteSpace(runtimeRole)) throw new InvalidOperationException("A separate runtime role is required.");
        await using (var role = new NpgsqlCommand("""
            SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin
                AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
                AND rolname <> current_user
                AND NOT EXISTS (SELECT 1 FROM pg_roles other WHERE other.rolname <> $1 AND pg_has_role($1,other.oid,'MEMBER')))
            """, connection, transaction))
        {
            role.Parameters.AddWithValue(runtimeRole);
            if (await role.ExecuteScalarAsync() is not true)
                throw new InvalidOperationException("Runtime role must already exist as a separate unprivileged login without role memberships.");
        }
        // A restored extension or definer function is additional authority, not something a
        // blanket GRANT should silently expose to the application.
        await using (var extensions = new NpgsqlCommand("""
            SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql')
                OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                    WHERE n.nspname='public' AND p.prosecdef)
            """, connection, transaction))
            if (await extensions.ExecuteScalarAsync() is true)
                throw new InvalidOperationException("Review additional extensions or SECURITY DEFINER functions before granting runtime access.");

        var quotedRole = new NpgsqlCommandBuilder().QuoteIdentifier(runtimeRole);
        var quotedDatabase = new NpgsqlCommandBuilder().QuoteIdentifier(connection.Database);
        await using var grant = new NpgsqlCommand($"""
            REVOKE ALL ON DATABASE {quotedDatabase} FROM {quotedRole};
            REVOKE CREATE, TEMPORARY ON DATABASE {quotedDatabase} FROM PUBLIC;
            GRANT CONNECT ON DATABASE {quotedDatabase} TO {quotedRole};
            REVOKE ALL ON SCHEMA public FROM {quotedRole};
            REVOKE CREATE ON SCHEMA public FROM PUBLIC;
            GRANT USAGE ON SCHEMA public TO {quotedRole};
            REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {quotedRole}, PUBLIC;
            GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {quotedRole};
            REVOKE ALL ON public.schema_versions, public.board_covenant FROM {quotedRole};
            GRANT SELECT ON public.schema_versions, public.board_covenant TO {quotedRole};
            REVOKE UPDATE, DELETE ON public.audit_events FROM {quotedRole};
            REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM {quotedRole}, PUBLIC;
            GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO {quotedRole};
            REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM {quotedRole}, PUBLIC;
            GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO {quotedRole};
            ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
            """, connection, transaction);
        await grant.ExecuteNonQueryAsync();
    }

    public static async Task VerifyAsync(NpgsqlConnection connection)
    {
        // Inspect effective authority, including NOINHERIT memberships usable with SET ROLE.
        // Startup refuses a privileged configuration rather than silently accepting a legacy
        // superuser connection. This is a startup guard, not continuous policy enforcement.
        await using var command = new NpgsqlCommand("""
            SELECT
              EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND
                (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
              OR session_user <> current_user
              OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname<>current_user AND pg_has_role(current_user,oid,'MEMBER'))
              OR has_database_privilege(current_user,current_database(),'CREATE')
              OR has_database_privilege(current_user,current_database(),'TEMP')
              OR EXISTS (SELECT 1 FROM pg_database WHERE datname=current_database() AND datdba=(SELECT oid FROM pg_roles WHERE rolname=current_user))
              OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname<>'information_schema'
                AND (has_schema_privilege(current_user,oid,'CREATE') OR nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)))
              OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%'
                AND n.nspname<>'information_schema' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user))
              OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT LIKE 'pg_%'
                AND n.nspname<>'information_schema' AND (p.proowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
                  OR (p.prosecdef AND has_function_privilege(current_user,p.oid,'EXECUTE'))))
              OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname NOT LIKE 'pg_%'
                AND n.nspname<>'information_schema' AND t.typowner=(SELECT oid FROM pg_roles WHERE rolname=current_user))
              OR EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql')
              OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='pg_catalog'
                AND p.proname IN ('pg_read_file','pg_read_binary_file','pg_stat_file','pg_ls_dir','lo_import','lo_export',
                  'pg_write_file','pg_file_write','pg_file_rename','pg_file_unlink','pg_reload_conf','pg_rotate_logfile')
                AND has_function_privilege(current_user,p.oid,'EXECUTE'))
              OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
                AND c.relkind IN ('r','p','v','m','f') AND (has_table_privilege(current_user,c.oid,'TRUNCATE')
                  OR has_table_privilege(current_user,c.oid,'TRIGGER') OR has_table_privilege(current_user,c.oid,'REFERENCES')))
              OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
                AND c.relkind='S' AND has_sequence_privilege(current_user,c.oid,'UPDATE'))
              OR has_table_privilege(current_user,'public.schema_versions','INSERT,UPDATE,DELETE')
              OR has_any_column_privilege(current_user,'public.schema_versions','INSERT,UPDATE')
              OR has_table_privilege(current_user,'public.board_covenant','INSERT,UPDATE,DELETE')
              OR has_any_column_privilege(current_user,'public.board_covenant','INSERT,UPDATE')
              OR has_table_privilege(current_user,'public.audit_events','UPDATE,DELETE')
              OR has_any_column_privilege(current_user,'public.audit_events','UPDATE')
            """, connection);
        if (await command.ExecuteScalarAsync() is true)
            throw new InvalidOperationException("Database runtime credential has prohibited privileges or unreviewed extensions. Use the separate migration command and an unprivileged runtime login.");
    }
}
