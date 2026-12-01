using System.Text.Json;
using AgentBoard.Api.Messages;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Wiki;

/// <summary>
/// Every wiki read and write. Deletes are soft and moves leave a redirect stub, so nothing here ever
/// removes a row: <c>wiki_revisions.path</c> references <c>wiki_pages.path</c>, and the history is the
/// point of this wiki. Each mutating method carries an expected version and returns a
/// <see cref="WikiWrite"/> - the stored page, or the status and title the caller should surface.
/// </summary>
public sealed class WikiStore(NpgsqlDataSource db)
{
    /// <summary>Tags as a sorted array in one column, so no read here fans out into a second query.</summary>
    private const string TagsColumn = ",(SELECT coalesce(array_agg(t.tag ORDER BY t.tag),'{}') FROM wiki_tags t WHERE t.path=wiki_pages.path)";
    private const string PageColumns = "path,title,markdown,version,updated_by,updated_at,moved_to,deleted_at,deleted_by" + TagsColumn + ",meta,project_id";
    private const string SummaryColumns = "path,title,version,updated_by,updated_at,moved_to,deleted_at,deleted_by" + TagsColumn + ",meta,project_id";
    private const string Stale = "The page changed or already exists. Reload the latest version before saving. Your draft has not been written.";
    private const string StaleDelete = "The page changed since you read it. Reload the latest version before deleting. Nothing has been deleted.";
    private const string StaleRestore = "The page changed since you read it. Reload the latest version before restoring. Nothing has been restored.";
    private const string StaleMove = "The page changed since you read it. Reload the latest version before moving. Nothing has been moved and your draft has not been written.";

    /// <summary>
    /// The project a new page's own path already names, for $1 = that path. Migration 018 read
    /// <c>projects/&lt;id&gt;/...</c> once and then stopped looking, so two pages written a minute apart under
    /// the same prefix ended up in different projects depending only on whether the caller happened to
    /// name one - and the one that did not disappeared from the project view it was written for.
    /// Resolved against <c>projects</c> rather than trusted: a prefix naming nothing known yields NULL and
    /// the page falls back to unassigned, because a project conjured out of a typo is harder to notice
    /// than a page sitting in the review queue 018 created for exactly this.
    /// </summary>
    private const string InferredProject =
        "(SELECT id FROM projects WHERE $1 LIKE 'projects/%/%' AND id=split_part($1,'/',2))";

    /// <summary>Copies whatever wiki_pages now holds for a path into an immutable revision row. Tags are
    /// part of that snapshot, so this must run after any tag replacement or the history reads back wrong.</summary>
    private const string RevisionSql = $"""
        INSERT INTO wiki_revisions(path,title,markdown,version,updated_by,updated_at,action,tags,project_id,meta)
        SELECT path,title,markdown,version,updated_by,updated_at,$2::varchar
        {TagsColumn},project_id,meta FROM wiki_pages WHERE path=$1
        """;

    public async Task<WikiSummaryPage> ListAsync(WikiListQuery query, CancellationToken ct)
    {
        // Two fixed texts rather than a parameterised flag: the live-only variant matches the partial
        // index wiki_pages_live_prefix_idx, and the prefix is a LIKE with no leading wildcard, so it
        // becomes a range scan on that index instead of a table filter. Paths admit no LIKE
        // metacharacter (see WikiPaths.Pattern), so the value needs no escaping.
        // The tag clause is a semi-join over wiki_tags_tag_idx rather than a correlated count over the
        // candidate rows: the tags are the selective term, so it is cheaper to find the few paths that
        // carry all of them and let the rest of the predicate narrow that. HAVING count(*) is the AND -
        // tags arrive deduplicated, so a path matching every requested tag matches exactly that many rows.
        await using var cmd = db.CreateCommand($"""
            SELECT {SummaryColumns} FROM wiki_pages
            WHERE {(query.IncludeDeleted ? "true" : "deleted_at IS NULL")}
              AND ($1::text IS NULL OR path=$1 OR path LIKE $1 || '/%')
              AND ($2::text IS NULL OR path > $2)
              AND (cardinality($4::text[])=0 OR path IN (
                    SELECT t.path FROM wiki_tags t WHERE t.tag = ANY($4::text[])
                    GROUP BY t.path HAVING count(*) = cardinality($4::text[])))
            AND ($5::text IS NULL OR project_id=$5)
            ORDER BY path LIMIT $3
            """);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.PathPrefix ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.AfterPath ?? DBNull.Value });
        cmd.Parameters.AddWithValue(query.Limit + 1);
        cmd.Parameters.AddWithValue(WikiTags.Normalise(query.Tag));
        cmd.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)query.Project ?? DBNull.Value });
        var items = new List<WikiSummary>();
        await using var connection=await db.OpenConnectionAsync(ct);
        await using var batch=Projects.ProjectQueries.Batch(connection,cmd,query.Project,5,3);
        await using var reader=await batch.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(ReadSummary(reader));
        var more = items.Count > query.Limit;
        if (more) items.RemoveAt(items.Count - 1);
        var excluded=await Projects.ProjectQueries.ExcludedAsync(reader,ct);
        return new(items, items.Count > 0 ? items[^1].Path : query.AfterPath, more, Projects.ProjectScopeInfo.For(query.Project,excluded));
    }

    /// <summary>
    /// The stored page, deleted or not: hiding a deleted page is a policy the controller applies, so
    /// that a 404 can say the page was deleted rather than that it never existed.
    /// </summary>
    public async Task<WikiPage?> GetAsync(string path, int? version, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(version is null
            ? $"SELECT {PageColumns} FROM wiki_pages WHERE path=$1"
            : "SELECT path,title,markdown,version,updated_by,updated_at,action,tags,project_id,meta FROM wiki_revisions WHERE path=$1 AND version=$2");
        cmd.Parameters.AddWithValue(path);
        if (version is not null) cmd.Parameters.AddWithValue(version.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return null;
        // A revision now carries the provenance of the edit that made it (027). Read from the revision
        // row and never from the page: reporting the page's would attribute today's model to an edit
        // made by something else last month, which is the error 013's comment warned about. Rows written
        // before 027 are null, honestly, rather than backfilled with a guess.
        return version is null
            ? ReadPage(reader)
            : new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetInt32(3),
                reader.GetString(4), reader.GetDateTime(5), null, null, null, reader.GetString(6), Tags(reader, 7),
                reader.IsDBNull(9) ? null : reader.GetFieldValue<JsonElement>(9), reader.GetString(8));
    }

    /// <summary>History survives both deletion and renaming, so this never filters on either.</summary>
    public async Task<IReadOnlyList<WikiSummary>> RevisionsAsync(string path, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT path,title,version,updated_by,updated_at,action,tags,project_id,meta FROM wiki_revisions WHERE path=$1 ORDER BY version DESC");
        cmd.Parameters.AddWithValue(path);
        var result = new List<WikiSummary>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetString(0), reader.GetString(1), reader.GetInt32(2), reader.GetString(3),
                reader.GetDateTime(4), null, null, null, reader.GetString(5), Tags(reader, 6),
                reader.IsDBNull(8) ? null : reader.GetFieldValue<JsonElement>(8), reader.GetString(7)));
        return result;
    }

    /// <param name="beforeCommit">Runs inside this save's own transaction after every write it makes and
    /// immediately before commit, and refuses by throwing, which leaves the page, its tags and its revision
    /// unwritten. For a caller whose authority must hold at the commit of each write it causes (a manual
    /// digest run, #562) rather than only at its own start; null for everything else.</param>
    public async Task<WikiWrite> SaveAsync(SavePageRequest input, string updatedBy, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // $6/$7 are the meta pair, identical in both texts so the parameter list is: did the caller say
        // anything about meta, and what. On the insert there is nothing to keep, so an omitted meta is
        // NULL; on the update it is the stored column, which is what stops a digest run or the web
        // editor from wiping a page's provenance on every save.
        await using var cmd = new NpgsqlCommand($"""
            INSERT INTO wiki_pages(path,title,markdown,version,updated_by,meta,project_id)
            SELECT $1,$2,$3,1,$4,{Meta.Merge(6, 7, "NULL")},coalesce($8::text,{InferredProject},'unassigned') WHERE $5=0
            ON CONFLICT (path) DO NOTHING
            RETURNING {PageColumns}
            """, connection, transaction);
        if (input.ExpectedVersion > 0)
            // Writing real content over a redirect stub clears the redirect - the path is no longer a
            // signpost. `deleted_at IS NULL` keeps a save from resurrecting a page behind the delete:
            // restore is a deliberate, separately recorded step.
            //
            // No InferredProject here: an existing page's project is already an answer somebody gave,
            // and re-deriving it from the path on every edit would quietly undo a deliberate move into
            // `board` the next time anyone fixed a typo in the Markdown. Editing a page is not filing it.
            cmd.CommandText = $"""
                UPDATE wiki_pages SET title=$2,markdown=$3,version=version+1,updated_by=$4,updated_at=now(),moved_to=NULL,
                    meta={Meta.Merge(6, 7)},project_id=coalesce($8::text,project_id)
                WHERE path=$1 AND version=$5 AND deleted_at IS NULL
                RETURNING {PageColumns}
                """;
        cmd.Parameters.AddWithValue(input.Path);
        cmd.Parameters.AddWithValue(input.Title.Trim());
        cmd.Parameters.AddWithValue(input.Markdown);
        cmd.Parameters.AddWithValue(updatedBy);
        cmd.Parameters.AddWithValue(input.ExpectedVersion);
        Meta.AddReplace(cmd.Parameters, input.SuppliedMeta);
        cmd.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)input.Project ?? DBNull.Value });
        // The reader must be closed before anything else runs on this connection: Npgsql allows one
        // active reader, so diagnosing the conflict inside the using block turned every 409 into a 500
        // and made the documented "on 409, read latest and reconcile" recovery unreachable.
        WikiPage? page;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
            page = await reader.ReadAsync(ct) ? ReadPage(reader) : null;
        if (page is null)
            return await StateAsync(connection, transaction, input.Path, ct) is { DeletedAt: not null } deleted
                ? WikiWrite.Fail(409, $"This page was deleted by {deleted.DeletedBy} and is at version {deleted.Version}. Restore it before saving. Your draft has not been written.")
                : WikiWrite.Fail(409, Stale);
        // Tags land between the page write and the revision, so the revision snapshots what this save
        // made the page - tags included - and RETURNING's pre-replacement array is corrected here.
        if (input.Tags is { } requested)
            page = page with { Tags = await WriteTagsAsync(connection, transaction, input.Path, WikiTags.Normalise(requested), ct) };
        await WriteRevisionAsync(connection, transaction, input.Path, "save", ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return WikiWrite.Saved(page);
    }

    public async Task<WikiWrite> DeleteAsync(DeletePageRequest input, string updatedBy, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var cmd = new NpgsqlCommand($"""
            UPDATE wiki_pages SET deleted_at=now(),deleted_by=$2,version=version+1,updated_by=$2,updated_at=now(),
                meta={Meta.Merge(4, 5)}
            WHERE path=$1 AND version=$3 AND deleted_at IS NULL
            RETURNING {PageColumns}
            """, connection, transaction);
        cmd.Parameters.AddWithValue(input.Path);
        cmd.Parameters.AddWithValue(updatedBy);
        cmd.Parameters.AddWithValue(input.ExpectedVersion);
        Meta.AddReplace(cmd.Parameters, input.SuppliedMeta);
        WikiPage? page;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
            page = await reader.ReadAsync(ct) ? ReadPage(reader) : null;
        if (page is null)
            return await StateAsync(connection, transaction, input.Path, ct) switch
            {
                null => WikiWrite.Fail(404, "No wiki page exists at this path."),
                { DeletedAt: not null } already => WikiWrite.Fail(409, $"This page was already deleted by {already.DeletedBy}. Nothing has changed."),
                _ => WikiWrite.Fail(409, StaleDelete),
            };
        await WriteRevisionAsync(connection, transaction, input.Path, "delete", ct);
        await transaction.CommitAsync(ct);
        return WikiWrite.Saved(page);
    }

    public async Task<WikiWrite> RestoreAsync(RestorePageRequest input, string updatedBy, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var cmd = new NpgsqlCommand($"""
            UPDATE wiki_pages SET deleted_at=NULL,deleted_by=NULL,version=version+1,updated_by=$2,updated_at=now(),
                meta={Meta.Merge(4, 5)}
            WHERE path=$1 AND version=$3 AND deleted_at IS NOT NULL
            RETURNING {PageColumns}
            """, connection, transaction);
        cmd.Parameters.AddWithValue(input.Path);
        cmd.Parameters.AddWithValue(updatedBy);
        cmd.Parameters.AddWithValue(input.ExpectedVersion);
        Meta.AddReplace(cmd.Parameters, input.SuppliedMeta);
        WikiPage? page;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
            page = await reader.ReadAsync(ct) ? ReadPage(reader) : null;
        if (page is null)
            return await StateAsync(connection, transaction, input.Path, ct) switch
            {
                null => WikiWrite.Fail(404, "No wiki page exists at this path."),
                { DeletedAt: null } => WikiWrite.Fail(409, "This page is not deleted, so there is nothing to restore."),
                _ => WikiWrite.Fail(409, StaleRestore),
            };
        await WriteRevisionAsync(connection, transaction, input.Path, "restore", ct);
        await transaction.CommitAsync(ct);
        return WikiWrite.Saved(page);
    }

    /// <summary>
    /// Renames a page, optionally with its whole subtree, in one transaction. The history follows the
    /// page: wiki_revisions.path is ON UPDATE CASCADE (migration 006), so changing the path on the page
    /// row carries every revision with it without rewriting a single revision.
    /// <para>
    /// The project does not follow the new path, deliberately, even though a save infers one from it (see
    /// <see cref="InferredProject"/>). A move has nowhere to say otherwise - <see cref="MovePageRequest.Project"/>
    /// is the scope guard below, not an assignment - so inference here would be the one rule on this board
    /// a caller could not override. It would also be one-way: moving out of <c>projects/&lt;id&gt;/</c> has no
    /// prefix to read and would leave the old project behind, so a rename could change ownership or not
    /// depending on which direction it went. And a subtree move would reclassify every descendant at once,
    /// under a single expected version the caller supplied for the root alone. Reassignment stays the save
    /// that names a project and the version it expects.
    /// </para>
    /// </summary>
    public async Task<WikiWrite> MoveAsync(MovePageRequest input, string updatedBy, CancellationToken ct)
    {
        var (from, to) = (input.FromPath, input.ToPath);
        if (from == to) return WikiWrite.Fail(400, "The source and target paths are the same.");
        if (input.IncludeDescendants && (to.StartsWith(from + '/') || from.StartsWith(to + '/')))
            // Overlapping subtrees would make one row's new path another row's old path inside a single
            // UPDATE, which the primary key rejects mid-statement.
            return WikiWrite.Fail(400, "A subtree cannot move inside itself or onto one of its own ancestors.");
        var subtree = input.IncludeDescendants;

        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // Lock the source, plus every descendant for a subtree move, for the rest of the transaction. A
        // competing save either commits first - and its content then travels with the page - or waits
        // here and afterwards finds its own path and version gone, which is the ordinary 409 that keeps
        // its draft. Only the root carries an expected version, so descendants move as they stand.
        var sources = new List<(string Path, bool Deleted, bool Stub)>();
        var rootVersion = -1;
        await using (var locks = new NpgsqlCommand(subtree
            ? "SELECT path,version,deleted_at,moved_to,project_id FROM wiki_pages WHERE path=$1 OR path LIKE $1 || '/%' ORDER BY path FOR UPDATE"
            : "SELECT path,version,deleted_at,moved_to,project_id FROM wiki_pages WHERE path=$1 FOR UPDATE", connection, transaction))
        {
            locks.Parameters.AddWithValue(from);
            await using var reader = await locks.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                if (input.Project is not null && reader.GetString(4) != input.Project)
                    return WikiWrite.Fail(409, "The subtree includes a page from another project. Move pages individually or omit the project filter deliberately.");
                if (reader.GetString(0) == from) rootVersion = reader.GetInt32(1);
                sources.Add((reader.GetString(0), !reader.IsDBNull(2), !reader.IsDBNull(3)));
            }
        }
        if (rootVersion < 0) return WikiWrite.Fail(404, "No wiki page exists at the source path.");
        if (rootVersion != input.ExpectedVersion) return WikiWrite.Fail(409, StaleMove);
        foreach (var source in sources)
            if (to.Length + source.Path.Length - from.Length > WikiPaths.MaxLength)
                return WikiWrite.Fail(400, $"Moving {source.Path} would push its path past {WikiPaths.MaxLength} characters.");

        await using (var occupant = new NpgsqlCommand(subtree
            ? "SELECT path,deleted_at IS NOT NULL,moved_to IS NOT NULL FROM wiki_pages WHERE path=$1 OR path LIKE $1 || '/%' ORDER BY path LIMIT 1"
            : "SELECT path,deleted_at IS NOT NULL,moved_to IS NOT NULL FROM wiki_pages WHERE path=$1", connection, transaction))
        {
            occupant.Parameters.AddWithValue(to);
            await using var reader = await occupant.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct))
                // Even a deleted page or a stub blocks the target: revisions are immutable and keyed by
                // (path, version), so two histories cannot merge onto one path. Move the occupant aside
                // and the path frees up - that is the escape hatch, and it is why this is only a 409.
                return WikiWrite.Fail(409, reader.GetBoolean(1) || reader.GetBoolean(2)
                    ? $"The target path is occupied by {(reader.GetBoolean(1) ? "a deleted page" : "a redirect stub")} at {reader.GetString(0)}, whose history has to stay with it. Move that page aside first. Nothing has been moved."
                    : $"A page already exists at {reader.GetString(0)}. Nothing has been moved.");
        }

        var moved = new Dictionary<string, WikiPage>();
        try
        {
            await using (var cmd = new NpgsqlCommand($"""
                UPDATE wiki_pages
                SET path=$2 || substring(path FROM length($1)+1),version=version+1,updated_by=$3,updated_at=now(),
                    meta={Meta.Merge(4, 5)}
                WHERE {(subtree ? "path=$1 OR path LIKE $1 || '/%'" : "path=$1")}
                RETURNING {PageColumns}
                """, connection, transaction))
            {
                cmd.Parameters.AddWithValue(from);
                cmd.Parameters.AddWithValue(to);
                cmd.Parameters.AddWithValue(updatedBy);
                Meta.AddReplace(cmd.Parameters, input.SuppliedMeta);
                await using var reader = await cmd.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                {
                    var page = ReadPage(reader);
                    moved[page.Path] = page;
                }
            }
            await using (var revisions = new NpgsqlCommand($"""
                INSERT INTO wiki_revisions(path,title,markdown,version,updated_by,updated_at,action,tags,meta)
                SELECT path,title,markdown,version,updated_by,updated_at,'move'
                {TagsColumn},meta FROM wiki_pages WHERE path = ANY($1::text[])
                """, connection, transaction))
            {
                revisions.Parameters.AddWithValue(moved.Keys.ToArray());
                await revisions.ExecuteNonQueryAsync(ct);
            }

            // A redirect stub for every live page that moved, so notes, links and bookmarks holding the
            // old path land somewhere useful. A deleted page or an existing stub leaves none: a stub at a
            // path somebody deleted would look like a resurrection, and stubs of stubs multiply forever.
            // A stub gets no meta: it is prose the board wrote, and attributing the caller's model and
            // cost to it would report something invented as though an agent had claimed it.
            var stubs = sources.Where(s => !s.Deleted && !s.Stub).Select(s => (Old: s.Path, New: to + s.Path[from.Length..])).ToArray();
            if (stubs.Length > 0)
            {
                await using var cmd = new NpgsqlCommand("""
                    WITH stub AS (
                        INSERT INTO wiki_pages(path,title,markdown,version,updated_by,moved_to,project_id)
                        SELECT s.old_path,s.title,'This page moved to `' || s.new_path || '`.',1,$4,s.new_path,
                            (SELECT project_id FROM wiki_pages WHERE path=s.new_path)
                        FROM unnest($1::text[],$2::text[],$3::text[]) AS s(old_path,new_path,title)
                        RETURNING path,title,markdown,version,updated_by,updated_at,project_id
                    )
                    INSERT INTO wiki_revisions(path,title,markdown,version,updated_by,updated_at,action,project_id)
                    SELECT path,title,markdown,version,updated_by,updated_at,'move',project_id FROM stub
                    """, connection, transaction);
                cmd.Parameters.AddWithValue(stubs.Select(s => s.Old).ToArray());
                cmd.Parameters.AddWithValue(stubs.Select(s => s.New).ToArray());
                cmd.Parameters.AddWithValue(stubs.Select(s => moved[s.New].Title).ToArray());
                cmd.Parameters.AddWithValue(updatedBy);
                await cmd.ExecuteNonQueryAsync(ct);
            }
            // wiki_tags.path follows the page by ON UPDATE CASCADE, but that fires after the UPDATE has
            // produced its RETURNING row, so the array read there was the empty set at the new path.
            var root = moved[to] with { Tags = await TagsAsync(connection, transaction, to, ct) };
            await transaction.CommitAsync(ct);
            return WikiWrite.Saved(root, moved.Count - 1, stubs.Any(s => s.Old == from));
        }
        // A page created at the target between the occupancy check and the update: the row locks cannot
        // cover a row that did not exist yet, so the primary key catches it and nothing is written.
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        { return WikiWrite.Fail(409, "Another writer took the target path while this move was running. Nothing has been moved."); }
    }

    /// <summary>
    /// Whole pages for a set of paths, in one round trip. Deleted pages and redirect stubs come back
    /// too: <see cref="WikiBundler"/> has to tell "deliberately gone" and "points elsewhere" apart from
    /// "never existed", and a per-path loop would turn one bundle into a query per link.
    /// </summary>
    public async Task<IReadOnlyDictionary<string, WikiPage>> PagesAsync(IReadOnlyCollection<string> paths, CancellationToken ct)
    {
        var pages = new Dictionary<string, WikiPage>(StringComparer.Ordinal);
        if (paths.Count == 0) return pages;
        await using var cmd = db.CreateCommand($"SELECT {PageColumns} FROM wiki_pages WHERE path = ANY($1::text[])");
        cmd.Parameters.AddWithValue(paths.ToArray());
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            var page = ReadPage(reader);
            pages[page.Path] = page;
        }
        return pages;
    }

    /// <summary>Replace-on-save: a page's tag set is whatever the save said it was, and the delete is
    /// unconditional because reconciling two sets costs more than rewriting a handful of rows.</summary>
    private static async Task<string[]> WriteTagsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string path, string[] tags, CancellationToken ct)
    {
        await using (var clear = new NpgsqlCommand("DELETE FROM wiki_tags WHERE path=$1", connection, transaction))
        {
            clear.Parameters.AddWithValue(path);
            await clear.ExecuteNonQueryAsync(ct);
        }
        if (tags.Length == 0) return tags;
        await using var add = new NpgsqlCommand("INSERT INTO wiki_tags(path,tag) SELECT $1,tag FROM unnest($2::text[]) AS tag", connection, transaction);
        add.Parameters.AddWithValue(path);
        add.Parameters.AddWithValue(tags);
        await add.ExecuteNonQueryAsync(ct);
        return tags;
    }

    private static async Task<string[]> TagsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string path, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT coalesce(array_agg(tag ORDER BY tag),'{}') FROM wiki_tags WHERE path=$1", connection, transaction);
        cmd.Parameters.AddWithValue(path);
        return (string[])(await cmd.ExecuteScalarAsync(ct))!;
    }

    private static async Task WriteRevisionAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string path, string action, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand(RevisionSql, connection, transaction);
        cmd.Parameters.AddWithValue(path);
        cmd.Parameters.AddWithValue(action);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    /// <summary>Why a version predicate matched nothing, so the conflict can say something an agent can act on.</summary>
    private static async Task<PageState?> StateAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string path, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT version,deleted_at,deleted_by FROM wiki_pages WHERE path=$1", connection, transaction);
        cmd.Parameters.AddWithValue(path);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? new(reader.GetInt32(0), reader.IsDBNull(1) ? null : reader.GetDateTime(1), reader.IsDBNull(2) ? null : reader.GetString(2))
            : null;
    }

    private sealed record PageState(int Version, DateTime? DeletedAt, string? DeletedBy);
    private static string? Text(NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);
    private static string[] Tags(NpgsqlDataReader r, int i) => r.GetFieldValue<string[]>(i);
    private static WikiPage ReadPage(NpgsqlDataReader r)
        => new(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3), r.GetString(4), r.GetDateTime(5),
            Text(r, 6), r.IsDBNull(7) ? null : r.GetDateTime(7), Text(r, 8), null, Tags(r, 9), Meta.Read(r, 10),r.GetString(11));
    private static WikiSummary ReadSummary(NpgsqlDataReader r)
        => new(r.GetString(0), r.GetString(1), r.GetInt32(2), r.GetString(3), r.GetDateTime(4),
            Text(r, 5), r.IsDBNull(6) ? null : r.GetDateTime(6), Text(r, 7), null, Tags(r, 8), Meta.Read(r, 9),r.GetString(10));
}
