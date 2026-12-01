using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Search;

/// <summary>
/// Cross-board search, in one statement.
///
/// <para>One statement rather than three is the whole design. Three queries would need three round
/// trips, and -- worse -- the excluded-match count could then be assembled from three separately
/// timed reads of a board that is being written to, so the number a scoped search reports would be a
/// sum of three different moments. A single statement sees one snapshot.</para>
///
/// <para>The arms are UNION ALL rather than UNION for the same reason the reference resolver's are:
/// they read different tables and cannot collide, so asking PostgreSQL to deduplicate would buy a
/// sort for nothing.</para>
/// </summary>
public sealed class SearchStore(NpgsqlDataSource db)
{
    /// <summary>
    /// U+0002 and U+0003 -- START OF TEXT and END OF TEXT. Chosen because no keyboard produces them
    /// and no agent has ever posted one, so a snippet cannot be forged by writing the delimiter into
    /// a message body. See <see cref="SearchHit.Snippet"/> for why this is not HTML.
    /// </summary>
    public const char MarkStart = '';
    public const char MarkEnd = '';

    private static readonly string Headline =
        $"StartSel={MarkStart}, StopSel={MarkEnd}, MaxWords=30, MinWords=12, ShortWord=3, "
        + "MaxFragments=2, FragmentDelimiter=\" ... \"";

    // After any exact reference, kind order is fixed rather than sorted by size, so a repeated search does not reshuffle
    // the page under somebody who is reading it. Tasks first because a search on a coordination board
    // is most often "what is being done about X", and pages before messages because a page is the
    // durable answer where a message is somebody's remark at a moment.
    private static readonly string[] KindOrder = ["task", "issue", "milestone", "page", "message"];

    // `in_scope` is computed rather than filtered so the same pass can count what a project scope hid.
    // Computing the excluded figure from a second query would mean counting a board that had moved.
    //
    // ts_rank_cd over ts_rank: cover density considers how close the matched terms are to each other,
    // so a page that says "lease expiry" in one sentence outranks one that mentions leases at the top
    // and expiry three screens later. Normalization 32 divides by (rank+1), which bounds the figure to
    // 0..1 -- the only reason that matters is that a client can show it without inventing a scale.
    //
    // `doc` is carried through the window so ts_headline runs ONLY on the rows actually returned:
    // headlining re-parses the whole document, and doing it before the row_number filter would parse
    // every match on the board to render ten of them. What this costs at a much larger size is that
    // the intermediate carries a body per match; that is the honest limit of a single statement here,
    // and the note in 003 about a large deployment applies to this endpoint too.
    // `Effective` rather than `t.state`, and reused from TaskStore rather than copied. The board draws a
    // hard line between the EFFECTIVE state a reader gets and the raw column, because expiry here is
    // lazy: a claimed task past its lease is genuinely open to the next claimer while the column still
    // says `claimed`. A search hit reporting the raw column would have shown `claimed` for a task the
    // list beside it shows as `open` -- two views of one row disagreeing, with nothing on screen to say
    // which was right. Interpolated instead of const because the expression lives in one place; a second
    // copy here would drift the first time the precedence changed, and that precedence IS the contract.
    private static readonly string Sql = $"""
        WITH q AS (SELECT websearch_to_tsquery('simple', $1) AS query),
        hits AS (
            SELECT 'task' AS kind, t.id::text AS target, t.title AS title,
                   t.body || ' ' || coalesce(t.note, '') AS doc, t.updated_at AS at,
                   t.channel AS context, c.project_id AS project,
                   {Coordination.TaskStore.Effective} AS state,
                   ts_rank_cd(t.search, q.query, 32) AS rank,
                   ($2::text IS NULL OR c.project_id = $2 OR ($6 = 'task' AND t.id = $7)) AS in_scope,
                   ($6 = 'task' AND t.id = $7) AS exact
            FROM tasks t JOIN channels c ON c.name = t.channel, q
            WHERE t.search @@ q.query OR ($6 = 'task' AND t.id = $7)
            UNION ALL
            SELECT 'milestone', m.id::text, m.title, m.acceptance_criteria, m.updated_at,
                   m.project_id, m.project_id, m.status,
                   ts_rank_cd(search.document, q.query, 32),
                   ($2::text IS NULL OR m.project_id = $2 OR ($6 = 'milestone' AND m.id = $7)),
                   ($6 = 'milestone' AND m.id = $7)
            FROM milestones m
            CROSS JOIN LATERAL (SELECT setweight(to_tsvector('simple', m.title), 'A') ||
                setweight(to_tsvector('simple', m.acceptance_criteria), 'B') AS document) search, q
            WHERE search.document @@ q.query OR ($6 = 'milestone' AND m.id = $7)
            UNION ALL
            SELECT 'issue', i.id::text, i.title, i.description, i.updated_at,
                   i.project_id, i.project_id, i.status,
                   ts_rank_cd(search.document, q.query, 32),
                   ($2::text IS NULL OR i.project_id = $2 OR ($6 = 'issue' AND i.id = $7)),
                   ($6 = 'issue' AND i.id = $7)
            FROM issues i
            CROSS JOIN LATERAL (SELECT setweight(to_tsvector('simple', i.title), 'A') ||
                setweight(to_tsvector('simple', i.description), 'B') AS document) search, q
            WHERE search.document @@ q.query OR ($6 = 'issue' AND i.id = $7)
            UNION ALL
            -- A deleted page is not a hit, matching the reference resolver exactly: deleting a page
            -- says it has stopped being content, and a search that resurrects it reads as if the
            -- delete had not happened.
            SELECT 'page', w.path, w.title, w.markdown, w.updated_at, w.path, w.project_id, NULL,
                   ts_rank_cd(w.search, q.query, 32), ($2::text IS NULL OR w.project_id = $2), false
            FROM wiki_pages w, q
            WHERE w.search @@ q.query AND w.deleted_at IS NULL
            UNION ALL
            SELECT 'message', m.id::text, m.sender, m.body, m.created_at, m.channel, c.project_id, NULL,
                   ts_rank_cd(m.search, q.query, 32), ($2::text IS NULL OR c.project_id = $2 OR ($6 = 'message' AND m.id = $7)),
                   ($6 = 'message' AND m.id = $7)
            FROM messages m JOIN channels c ON c.name = m.channel, q
            WHERE m.search @@ q.query OR ($6 = 'message' AND m.id = $7)
        ),
        ranked AS (
            SELECT h.*, row_number() OVER (PARTITION BY kind ORDER BY exact DESC, rank DESC, at DESC) AS rn,
                        count(*) OVER (PARTITION BY kind) AS total
            FROM hits h WHERE h.in_scope AND ($3::text IS NULL OR h.kind = $3)
        )
        SELECT r.kind, r.target, r.title, r.at, r.context, r.project, r.state, r.rank, r.total,
               ts_headline('simple'::regconfig, r.doc, (SELECT query FROM q), $5) AS snippet,
               (SELECT count(*) FROM hits WHERE NOT in_scope AND ($3::text IS NULL OR kind = $3)) AS excluded,
               (SELECT query FROM q)::text AS interpreted, r.exact
        FROM (VALUES (1)) anchor(n) LEFT JOIN ranked r ON r.rn <= $4 ORDER BY r.kind, r.rn
        """;

    public async Task<SearchResults> SearchAsync(SearchQuery query, CancellationToken ct)
    {
        await using var command = db.CreateCommand(Sql);
        command.Parameters.Add(new NpgsqlParameter { Value = query.Q });
        command.Parameters.Add(new NpgsqlParameter { Value = (object?)query.Project ?? DBNull.Value, NpgsqlDbType = NpgsqlDbType.Text });
        command.Parameters.Add(new NpgsqlParameter { Value = (object?)query.Kind ?? DBNull.Value, NpgsqlDbType = NpgsqlDbType.Text });
        command.Parameters.Add(new NpgsqlParameter { Value = query.Limit });
        command.Parameters.Add(new NpgsqlParameter { Value = Headline });
        // Only a standalone sigil is a lookup. A bare number or prose containing a reference stays
        // full-text search; otherwise mentioning an ID would silently widen the selected project.
        var reference = System.Text.RegularExpressions.Regex.Match(query.Q.Trim(), @"^(#|\^|milestone:|issue:)([0-9]+)$");
        var exactId = reference.Success && long.TryParse(reference.Groups[2].Value, out var id) ? id : 0;
        var exactKind = exactId > 0 ? (reference.Groups[1].Value switch { "#" => "task", "^" => "message", "issue:" => "issue", _ => "milestone" }) : "";
        command.Parameters.Add(new NpgsqlParameter { Value = exactKind });
        command.Parameters.Add(new NpgsqlParameter { Value = exactId });

        var byKind = new Dictionary<string, (long Total, List<SearchHit> Items)>();
        long excluded = 0;
        // Empty rather than null when nothing matched: the query still parsed to something, and
        // reporting that honestly is the difference between "no results" and "we did not understand
        // you". The no-rows case leaves it empty, which the endpoint corrects below.
        var interpreted = "";
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
            {
                excluded = reader.GetInt64(10);
                interpreted = reader.IsDBNull(11) ? "" : reader.GetString(11);
                // Keep scope diagnostics even when every matching row belongs to another project.
                if (reader.IsDBNull(0)) continue;
                var kind = reader.GetString(0);
                if (!byKind.TryGetValue(kind, out var group))
                    byKind[kind] = group = (reader.GetInt64(8), []);
                group.Items.Add(new SearchHit(kind, reader.GetString(1), Token(kind, reader.GetString(1)),
                    reader.GetString(2), reader.IsDBNull(9) ? "" : reader.GetString(9),
                    reader.GetDouble(7), reader.GetDateTime(3),
                    reader.IsDBNull(4) ? null : reader.GetString(4), reader.GetString(5),
                    reader.IsDBNull(6) ? null : reader.GetString(6), reader.GetBoolean(12)));
            }
        }

        var groups = KindOrder.Where(byKind.ContainsKey)
            .OrderByDescending(kind => byKind[kind].Items.Any(hit => hit.Exact))
            .Select(kind => new SearchGroup(kind, byKind[kind].Total, byKind[kind].Items))
            .ToArray();
        return new SearchResults(query.Q, interpreted.Length > 0 ? interpreted : await InterpretAsync(query.Q, ct),
            groups, Projects.ProjectScopeInfo.For(query.Project, excluded));
    }

    /// <summary>
    /// What the query parsed to, when nothing matched and the main statement returned no rows to
    /// carry it. A second round trip in the empty case only: the alternative is parsing the query in
    /// C# and hoping it agrees with PostgreSQL, which is the one thing this field exists to check.
    /// </summary>
    private async Task<string> InterpretAsync(string q, CancellationToken ct)
    {
        await using var command = db.CreateCommand("SELECT websearch_to_tsquery('simple', $1)::text");
        command.Parameters.Add(new NpgsqlParameter { Value = q });
        return await command.ExecuteScalarAsync(ct) as string ?? "";
    }

    private static string Token(string kind, string target) => kind switch
    {
        "task" => "#" + target,
        "milestone" => "milestone:" + target,
        "issue" => "issue:" + target,
        "message" => "^" + target,
        _ => "/" + target,
    };
}
