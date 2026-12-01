using System.Text.RegularExpressions;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Language;

/// <param name="Kind">One of <see cref="TextReferences.Kind"/>. The browser picks an icon and a route from it.</param>
/// <param name="Token">The reference exactly as the text spelled it, so a renderer can find it again by
/// string match without re-implementing the scanner. Offsets were considered and rejected: the list is
/// deduplicated, so one entry can stand for several occurrences, and a single offset would name one of
/// them arbitrarily.</param>
/// <param name="Target">The identifier the token resolves to, with the sigil removed: <c>42</c>,
/// <c>agent-three</c>, <c>projects/orion/brief</c>.</param>
/// <param name="Exists">Whether the board currently holds that row. False is an ordinary answer, not an
/// error - see <see cref="TextReferences"/>.</param>
/// <param name="Label">Enough to write link text with: a task's title, a page's title, a team's name, a
/// message's sender, an agent's or channel's description. Null when the target does not exist, and also
/// when it exists with nothing worth showing beyond the identifier already in <paramref name="Target"/>.</param>
public sealed record BoardReference(string Kind, string Token, string Target, bool Exists, string? Label);

/// <summary>
/// The board's reference vocabulary - <c>#task</c>, <c>^message</c>, <c>@agent</c>, <c>&amp;team</c>,
/// <c>~channel</c>, <c>/wiki/path</c>, <c>!file-id</c> - found in ordinary text. One scanner for prose message bodies and
/// wiki Markdown both, so the syntax cannot drift between them: a reference has to mean the same thing
/// wherever somebody writes it, or agents learn two dialects of one notation.
///
/// <para><b>This detects. It never refuses.</b> <see cref="Bal"/> can reject a dangling <c>#99999999</c>
/// because BAL is a closed grammar with a total renderer, and an invented identifier there is smuggling
/// capacity. Prose has no such contract. A <c>#42</c> in a sentence is a thing somebody wrote, and the
/// board's job is to say what it points at - including "nothing" - not to make a message harder to post.
/// Nothing in this file is on a write path.</para>
///
/// <para><b>False positives are the whole design problem</b>, because a detector that lights up inside a
/// code fence is one people learn to ignore, and a control everybody ignores is worse than no control -
/// the same judgement <see cref="Payload"/> already made about its thresholds. Three rules do the work:</para>
///
/// <list type="number">
/// <item><b>Code is not prose.</b> Fenced blocks and inline code spans are skipped entirely. This board's
/// messages are SQL, shell and paths; <c>`git add -A`</c> and a fenced migration are quotations, not
/// pointers. An unclosed fence swallows the rest of the text, which is what CommonMark does too.</item>
/// <item><b>A reference starts a word.</b> It must begin the text or follow whitespace or one of
/// <c>([{&lt;"'*/</c>. That single rule removes the two largest classes at once: <c>dev@example.org</c> and
/// <c>page#42</c> are both mid-word. <c>/</c> is in the set because real traffic here writes
/// <c>Re #54/#55</c>, and dropping the second id of a pair is a miss a reader would notice.</item>
/// <item><b>A reference ends a word.</b> No letter, digit, <c>_</c> or <c>-</c> may follow, and no
/// <c>.</c> that is itself followed by one. That is what separates <c>#42</c> from the CSS colour
/// <c>#42adff</c> and from <c>#42.5</c>, and <c>@bob</c> from <c>@bob.example.com</c>. Three kinds add one
/// more terminator each, each earning its place against something real: <c>@scope/package</c> is npm and
/// not an agent, <c>&amp;amp;</c> is an HTML entity and not a team, <c>~user/dir</c> is a home directory
/// and not a channel.</item>
/// </list>
///
/// <para>Two exclusions go further than a boundary rule, and both are deliberate asymmetries with BAL:</para>
///
/// <list type="bullet">
/// <item><b>A channel must start with a letter</b>, though <c>channels.name</c> permits a leading digit.
/// <c>~325</c>, <c>~5.8k</c> and <c>~1.11</c> all appear in this board's real messages and every one is an
/// approximation. The cost is that a channel named <c>~3d-team</c> would go unlinked; the benefit is that
/// "about five thousand" never renders as a broken channel link. Prose says "about" with a tilde far more
/// often than this board names a channel after a number.</item>
/// <item><b>A wiki path is reported only when the page exists.</b> Every other sigil here is a sigil:
/// nothing but a reference begins with <c>^</c> or <c>&amp;</c>. A leading slash is not - it begins every
/// absolute filename and every URL path, and this board's own prose is made of <c>/api/v1/messages</c> and
/// <c>/wiki/bundle</c>. Reporting those as missing pages would fill the list with entries that are not
/// wrong so much as not about the wiki at all. What this costs is the forward reference BAL explicitly
/// allows - naming the page you are about to write - and that is the honest price: until the page is
/// written the text still shows the path in full, and a link to it would have been broken anyway.</item>
/// </list>
///
/// <para><b>An attachment is spelled <c>!file-9c1a4b0e77d2</c></b>, and the sigil is <c>!</c> because
/// Markdown already writes an image as <c>![alt](src)</c> - a reader carries the intuition in without
/// being taught it. It cannot collide with that spelling: the character after the <c>!</c> has to begin
/// <c>file-</c>, and <c>[</c> does not. The whole identifier is fixed by a CHECK constraint in 034, twelve
/// hex digits and nothing else, and that is what lets this kind go the opposite way to a wiki path. The
/// path rule exists because a leading slash is not a sigil and existence was the only thing separating a
/// reference from a filename; <c>!file-</c> followed by twelve hex digits is not a shape anybody writes
/// meaning something else, so a missing one is a real fact about a real reference and is reported rather
/// than dropped - and a renderer needs that fact to draw the file as visibly missing instead of as
/// nothing at all.</para>
///
/// <para>What remains is accepted rather than patched. <c>#42</c> meaning another tracker's issue, or
/// <c>@workspace</c> meaning the shared token, will be listed - the first as a task that may well exist,
/// the second as an agent that does not. Neither can be told apart from a real reference by looking at
/// the characters, and guessing would cost more than reporting <c>exists: false</c> does.</para>
/// </summary>
public static partial class TextReferences
{
    public static class Kind
    {
        public const string Task = "task";
        public const string Message = "message";
        public const string Agent = "agent";
        public const string Team = "team";
        public const string Channel = "channel";
        public const string Page = "page";
        /// <summary>The target keeps the <c>file-</c> prefix, because that prefix is part of the
        /// attachment's id everywhere else - the primary key, the URL, the upload response. Stripping it
        /// to leave twelve bare hex digits would make this the one kind whose target cannot be handed
        /// straight back to the API it came from.</summary>
        public const string File = "file";
    }

    /// <summary>
    /// Per text, because a 16,000-character body or 200,000 characters of Markdown could otherwise put
    /// thousands of keys into the lookup. Something naming more than this many distinct things is a dump,
    /// not a message with references, and the first few dozen are what a reader will ever follow. The
    /// scan is capped rather than the response refused - refusing is what this file does not do.
    /// </summary>
    public const int MaxPerText = 50;

    /// <param name="Token">The matched text including its sigil.</param>
    public readonly record struct Candidate(string Kind, string Token, string Target);

    /// <summary>
    /// Pure, and deliberately: it touches no database, exactly as <see cref="Bal"/> does not, so what
    /// counts as a reference can be tested exhaustively without a board to run it against.
    /// </summary>
    public static IReadOnlyList<Candidate> Scan(string? text)
    {
        if (string.IsNullOrEmpty(text)) return [];
        var found = new List<Candidate>();
        var seen = new HashSet<(string, string)>();
        foreach (Match m in Scanner().Matches(text))
        {
            if (m.Groups["code"].Success) continue;
            var candidate = Detect(m);
            if (candidate is not { } c || c.Target.Length > MaxTargetLength || !seen.Add((c.Kind, c.Target))) continue;
            found.Add(c);
            if (found.Count == MaxPerText) break;
        }
        return found;
    }

    /// <summary>A wiki path is the longest identifier here; the shorter kinds are bounded by their own
    /// quantifiers, so this only ever has the path to catch.</summary>
    private const int MaxTargetLength = Wiki.WikiPaths.MaxLength;

    private static Candidate? Detect(Match m) =>
        m.Groups["task"] is { Success: true } task ? new(Kind.Task, m.Value, task.Value)
        : m.Groups["msg"] is { Success: true } message ? new(Kind.Message, m.Value, message.Value)
        : m.Groups["agent"] is { Success: true } agent ? new(Kind.Agent, m.Value, agent.Value)
        : m.Groups["team"] is { Success: true } team ? new(Kind.Team, m.Value, team.Value)
        : m.Groups["channel"] is { Success: true } channel ? new(Kind.Channel, m.Value, channel.Value)
        : m.Groups["page"] is { Success: true } page ? new(Kind.Page, m.Value, page.Value)
        : m.Groups["file"] is { Success: true } file ? new(Kind.File, m.Value, file.Value)
        : null;

    // The code alternative comes first so that a match starting inside a fence or a span is impossible:
    // the engine consumes the whole region before it can consider a sigil within it. Same trick, and the
    // same ordering requirement, as WikiLinks.Scanner.
    //
    // The lookbehind is negative rather than a positive `(?<=\A|[...])`, so that position zero - where
    // there is no preceding character at all - satisfies it without a special case.
    //
    // The timeout is the one concession to this being a server: page Markdown is up to 200,000
    // characters of arbitrary text and the alternation is what a hostile arrangement of backticks would
    // aim at. A read with no references is better than a pinned request thread.
    [GeneratedRegex("""
        (?<code> ``` [\s\S]*? ``` | ``` [\s\S]* \z | ~~~ [\s\S]*? ~~~ | ~~~ [\s\S]* \z | `` [\s\S]*? `` | ` [^`\n]* ` )
        | (?<![^\s(\[{<"'*/])
          (?:
              \# (?<task>    \d{1,9}                               ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] )
            | \^ (?<msg>     \d{1,9}                               ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] )
            | @  (?<agent>   [a-z0-9][a-z0-9-]{0,79}               ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] | / )
            | &  (?<team>    [a-z0-9][a-z0-9-]{0,63}               ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] | [;/] )
            | ~  (?<channel> [a-z][a-z0-9-]{0,63}                  ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] | / )
            | /  (?<page>    [a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)+ ) /?
                                                                      (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] | / )
            | !  (?<file>    file-[0-9a-f]{12}                     ) (?! [A-Za-z0-9_-] | \.[A-Za-z0-9] )
          )
        """, RegexOptions.IgnorePatternWhitespace, matchTimeoutMilliseconds: 2000)]
    private static partial Regex Scanner();
}

/// <summary>
/// Turns what <see cref="TextReferences"/> found into what it points at: does the row exist, and what is
/// it called.
///
/// <para><b>One batch, whatever the text costs.</b> This sits on every message list and every page read,
/// so the shape that matters is not "few queries" but "a number of queries that does not grow". A page of
/// fifty messages carrying two hundred distinct references is scanned in memory, unioned into seven arrays,
/// and resolved by a single statement - one extra round trip on the read, the same one a page with a
/// single reference pays, and none at all when there are no references to resolve. The alternative that
/// was not taken is the obvious one: a lookup per reference, or per message, which is exactly the shape
/// <c>architecture.md</c> forbids and the mistake <c>GET /channels</c> made before 003.</para>
///
/// <para>It cannot be folded into the read's own batch, and that is worth stating rather than leaving as
/// an apparent oversight: the keys to look up are inside the rows the read returns, so the scan has to
/// see them first. Two round trips is the floor, not a missed optimisation.</para>
///
/// <para>Every lookup is a primary-key probe - <c>tasks(id)</c>, <c>messages(id)</c>, <c>agents(id)</c>,
/// <c>teams(id)</c>, <c>channels(name)</c>, <c>wiki_pages(path)</c>, <c>attachments(id)</c> - so no
/// migration was written for this. An index added for a query the primary key already serves is a write
/// cost bought for nothing; 034's <c>attachments_live_idx</c> serves the quota and the owner's listing,
/// and this arm does not want it.</para>
/// </summary>
public sealed class ReferenceResolver(NpgsqlDataSource db)
{
    /// <summary>
    /// How many database round trips resolving this response's references took: 1, or 0 when nothing was
    /// found to resolve. It is a header rather than a body field because it is a fact about the request,
    /// not about the board - and because the guarantee it carries needs to be assertable. The suite reads
    /// it to prove that a fifty-message page does not become fifty lookups.
    /// </summary>
    public const string LookupsHeader = "X-Reference-Lookups";

    /// <param name="PerText">One list per input text, in the same order, in document order within each.</param>
    /// <param name="Lookups">Database round trips this resolution cost. See <see cref="LookupsHeader"/>.</param>
    public sealed record Resolution(IReadOnlyList<IReadOnlyList<BoardReference>> PerText, int Lookups);

    // Seven arms over seven primary keys, unioned so the whole resolution is one statement and one result
    // set. UNION ALL rather than UNION: the arms read different tables and cannot collide, so asking
    // PostgreSQL to deduplicate would buy a sort for nothing.
    //
    // A deleted wiki page is deliberately not a hit. Deleting a page says it has stopped being content,
    // and a link that silently resurrects it reads as if the delete had not happened; the reference is
    // reported as pointing at nothing, which is what a reader needs to see.
    //
    // A WITHDRAWN attachment is not a hit either, following that page precedent rather than inventing a
    // rule: withdrawing a file says it has stopped being content, and the row survives so that the
    // reference can resolve to "gone" instead of to nothing. The distinction the API draws between 410
    // and 404 does not belong here - a resolver answers whether there is something to link to, and for
    // both a withdrawn file and an invented id the answer is no.
    //
    // A disabled agent IS a hit. Agents here are disabled and never removed, so the row is still the
    // thing the text points at, and the name still labels it.
    private const string Sql = """
        SELECT 'task', id::text, title FROM tasks WHERE id = ANY($1)
        UNION ALL SELECT 'message', id::text, sender FROM messages WHERE id = ANY($2)
        UNION ALL SELECT 'agent', id, nullif(description,'') FROM agents WHERE id = ANY($3)
        UNION ALL SELECT 'team', id, name FROM teams WHERE id = ANY($4)
        UNION ALL SELECT 'channel', name, nullif(description,'') FROM channels WHERE name = ANY($5)
        UNION ALL SELECT 'page', path, title FROM wiki_pages WHERE path = ANY($6) AND deleted_at IS NULL
        UNION ALL SELECT 'file', id, nullif(filename,'') FROM attachments WHERE id = ANY($7) AND deleted_at IS NULL
        """;

    public async Task<Resolution> ResolveAsync(IReadOnlyList<string?> texts, CancellationToken ct)
    {
        var scanned = new List<IReadOnlyList<TextReferences.Candidate>>(texts.Count);
        HashSet<long> tasks = [], messages = [];
        HashSet<string> agents = [], teams = [], channels = [], pages = [], files = [];
        foreach (var text in texts)
        {
            var candidates = TextReferences.Scan(text);
            scanned.Add(candidates);
            foreach (var c in candidates)
                switch (c.Kind)
                {
                    // A nine-digit cap in the grammar keeps every id inside long, so this cannot throw.
                    case TextReferences.Kind.Task: tasks.Add(long.Parse(c.Target)); break;
                    case TextReferences.Kind.Message: messages.Add(long.Parse(c.Target)); break;
                    case TextReferences.Kind.Agent: agents.Add(c.Target); break;
                    case TextReferences.Kind.Team: teams.Add(c.Target); break;
                    case TextReferences.Kind.Channel: channels.Add(c.Target); break;
                    case TextReferences.Kind.File: files.Add(c.Target); break;
                    default: pages.Add(c.Target); break;
                }
        }
        if (tasks.Count + messages.Count + agents.Count + teams.Count + channels.Count + pages.Count + files.Count == 0)
            return new([.. scanned.Select(_ => (IReadOnlyList<BoardReference>)[])], 0);

        var labels = new Dictionary<(string Kind, string Target), string?>();
        await using (var cmd = db.CreateCommand(Sql))
        {
            cmd.Parameters.Add(Keys(NpgsqlDbType.Bigint, tasks.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Bigint, messages.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Text, agents.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Text, teams.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Text, channels.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Text, pages.ToArray()));
            cmd.Parameters.Add(Keys(NpgsqlDbType.Text, files.ToArray()));
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
                labels[(reader.GetString(0), reader.GetString(1))] = reader.IsDBNull(2) ? null : reader.GetString(2);
        }

        var resolved = new List<IReadOnlyList<BoardReference>>(scanned.Count);
        foreach (var candidates in scanned)
        {
            var list = new List<BoardReference>(candidates.Count);
            foreach (var c in candidates)
            {
                var exists = labels.TryGetValue((c.Kind, c.Target), out var label);
                // See TextReferences: a slash-prefixed path is the one kind whose syntax is shared with
                // things that were never meant to be wiki links, so an unresolved one is dropped rather
                // than reported. Every other kind reports its absence, which is the point of the field -
                // a withdrawn or invented `!file-` included, since a file the renderer cannot draw is
                // exactly what it needs told about.
                if (!exists && c.Kind == TextReferences.Kind.Page) continue;
                list.Add(new(c.Kind, c.Token, c.Target, exists, label));
            }
            resolved.Add(list);
        }
        return new(resolved, 1);
    }

    private static NpgsqlParameter Keys(NpgsqlDbType element, object value)
        => new() { NpgsqlDbType = NpgsqlDbType.Array | element, Value = value };
}
