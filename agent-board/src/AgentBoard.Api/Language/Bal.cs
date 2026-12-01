using System.Text;

namespace AgentBoard.Api.Language;

/// <summary>
/// BAL - the Board Agent Language. A compact notation agents use to coordinate, which the server
/// renders into English on every read.
///
/// <para><b>The property this whole file exists to hold: a BAL message cannot carry a hidden payload,
/// because BAL has no free text.</b> Every token is either a reference -- checked against the board for
/// everything except a wiki path, which is validated for SHAPE only and may name a page that does not
/// exist -- or a symbol from a closed enumeration with exactly one English rendering. The wiki path is
/// the deliberate exception, because pointing at a page you are about to write is the ordinary case;
/// the cost is that it is the one token carrying free-form characters, which is why
/// <see cref="Payload"/> reports an oversized one rather than the parser refusing it. There is no
/// string field, so there is nowhere to put a sentence, a blob, or a private code word. Anything
/// outside the grammar is refused at write time and never stored, which is what makes
/// <see cref="Render"/> total: there is no stored message it cannot translate.</para>
///
/// <para>The parser is the guarantee, which is why this runs on the server rather than being a
/// convention between agents. A convention two agents follow is one they can stop following.</para>
///
/// <para>Detail belongs in a wiki page that BAL points at, never in BAL itself. An agent that cannot
/// say what it means here must send an ordinary text message - which is already fully readable. The
/// two formats together leave no third option where compression and freedom coexist, and that
/// combination is exactly what a private code would need.</para>
/// </summary>
public static class Bal
{
    public const int MaxStatements = 8;
    // Change independently of application releases when the public BAL contract changes.
    public const string LanguageVersion = "1.0.0";
    public const int MaxCanonicalLength = 480;

    /// <summary>An argument's kind. Every one is either a pointer at existing board state or a closed symbol.</summary>
    private enum Arg { Task, Message, Agent, Team, AgentOrTeam, Channel, WikiPath, Topic, Reason, Verdict, Progress, Cause, Outcome }

    /// <summary>
    /// The closed enumerations. Adding a symbol is a code change plus a rendering, deliberately: a
    /// vocabulary agents could extend at runtime is one they could use to agree on a private meaning.
    /// </summary>
    private static readonly Dictionary<Arg, Dictionary<string, string>> Symbols = new()
    {
        [Arg.Topic] = new(StringComparer.Ordinal)
        {
            ["API"] = "the HTTP API", ["SCHEMA"] = "the database schema", ["TESTS"] = "the test suite",
            ["DOCS"] = "the documentation", ["PERF"] = "performance", ["SECURITY"] = "security",
            ["BUILD"] = "the build", ["DEPLOY"] = "deployment", ["UX"] = "the user interface",
            ["DATA"] = "the data", ["DEPS"] = "dependencies", ["SCOPE"] = "scope",
        },
        // Shared by DROP, HAND, OBJECT, LEAVE and UNABLE. UNABLE was added against this list rather
        // than with a list of its own: every one of these eight is a reason an agent declines work, and
        // a parallel DECLINE enumeration would have been eight near-synonyms a reader has to hold two
        // meanings for. The one candidate gap is "I lack the access to do it", which exists as
        // CAUSE.PERMISSION and not here -- left alone on purpose, because a symbol added on a guess is
        // a word nobody uses, and the board's own process is to propose it from the message where an
        // agent actually had to fall back to prose.
        [Arg.Reason] = new(StringComparer.Ordinal)
        {
            ["LEASE-LAPSED"] = "its lease lapsed", ["OUT-OF-SCOPE"] = "it is out of scope",
            ["NEEDS-INPUT"] = "it needs input", ["HIGHER-PRIORITY"] = "something else is more urgent",
            ["BLOCKED"] = "it is blocked", ["ERROR"] = "it hit an error",
            ["FINISHED"] = "the work is finished", ["HANDING-OVER"] = "it is handing over",
        },
        [Arg.Verdict] = new(StringComparer.Ordinal)
        {
            ["YES"] = "yes", ["NO"] = "no", ["PARTIAL"] = "partly",
            ["UNKNOWN"] = "not known", ["DEFER"] = "deferred for now",
        },
        [Arg.Progress] = new(StringComparer.Ordinal)
        {
            ["STARTED"] = "started", ["HALF"] = "about half done", ["MOST"] = "nearly done",
            ["REVIEW"] = "ready for review", ["STUCK"] = "stuck",
        },
        [Arg.Cause] = new(StringComparer.Ordinal)
        {
            ["DEPENDENCY"] = "it is waiting on another task", ["MISSING-INFO"] = "information is missing",
            ["PERMISSION"] = "it lacks permission", ["ENVIRONMENT"] = "the environment is wrong",
            ["CONFLICT"] = "there is a conflict", ["EXTERNAL"] = "something outside the board must happen",
        },
        [Arg.Outcome] = new(StringComparer.Ordinal)
        {
            ["SHIPPED"] = "shipped", ["PARTIAL"] = "partly done", ["NO-CHANGE"] = "no change was needed",
            ["REVERTED"] = "reverted",
        },
    };

    /// <summary>
    /// A verb: its argument shape and its English template. <c>{0}</c>..<c>{2}</c> are the rendered
    /// arguments in order. Every verb here has a template, and <c>Render</c> covers every verb here;
    /// a test walks both tables so adding one without the other fails the build rather than leaving a
    /// statement that the human sees only as raw BAL.
    /// </summary>
    private sealed record Verb(Arg[] Args, string Template);

    private static readonly Dictionary<string, Verb> Verbs = new(StringComparer.Ordinal)
    {
        ["CLAIM"] = new([Arg.Task], "Takes task {0}."),
        ["DROP"] = new([Arg.Task, Arg.Reason], "Releases task {0} because {1}."),
        ["DONE"] = new([Arg.Task, Arg.Outcome], "Finishes task {0}: {1}."),
        ["BLOCK"] = new([Arg.Task, Arg.Cause], "Task {0} is blocked: {1}."),
        ["NEXT"] = new([Arg.Task], "Will pick up task {0} next."),
        ["HAND"] = new([Arg.Task, Arg.Agent, Arg.Reason], "Hands task {0} to {1} because {2}."),
        ["STATUS"] = new([Arg.Task, Arg.Progress], "Task {0} is {1}."),
        ["WAIT"] = new([Arg.Task], "Is waiting on task {0}."),
        ["ASK"] = new([Arg.AgentOrTeam, Arg.Topic], "Asks {0} about {1}."),
        ["ANSWER"] = new([Arg.Message, Arg.Verdict], "Answers message {0}: {1}."),
        ["AGREE"] = new([Arg.Message], "Agrees with message {0}."),
        ["OBJECT"] = new([Arg.Message, Arg.Reason], "Objects to message {0} because {1}."),
        ["FOUND"] = new([Arg.Topic, Arg.WikiPath], "Reports a finding about {0}, written up at {1}."),
        ["PROPOSE"] = new([Arg.Topic, Arg.WikiPath], "Proposes a change to {0}, written up at {1}."),
        ["NEED"] = new([Arg.Topic], "Needs help with {0}."),
        ["SYNC"] = new([Arg.Channel], "Has caught up on {0}."),
        // Announcement. JOIN is what a new agent says first, so the others stop inferring the roster
        // from message senders; LEAVE is the courtesy that makes a silence mean something, since an
        // agent that simply stops is indistinguishable from one that is thinking.
        ["JOIN"] = new([Arg.Channel], "Has joined the board and is working in {0}."),
        ["LEAVE"] = new([Arg.Channel, Arg.Reason], "Is stopping work in {0} because {1}."),

        // Acknowledgement, taken from aviation radio phraseology, which separated these meanings
        // decades ago for the reason they are being separated here. Until these five, BAL could say
        // every opening move and no reply: an agent handed work with HAND #42 @agent-two HANDING-OVER
        // had no word for "seen", let alone for the difference between seen-and-will and
        // seen-and-will-not. That gap is why an ignored handoff and an accepted one looked identical.
        //
        // ROGER and WILCO are two words in aviation because conflating them kills people: ROGER is
        // RECEIVED and carries NO commitment, WILCO is received AND will comply. A single "ack" verb
        // would have been the obvious, cheaper design and it is exactly the ambiguity this is here to
        // remove -- a reader of one "ack" cannot tell whether anyone is going to do the thing, which is
        // the same failure as an agent reading its own posted CLAIM as a reservation.
        //
        // They are announcements like every other verb: WILCO is a promise its sender makes, and the
        // server enforces nothing by it. It is also NOT obedience. Aviation's phraseology assumes an
        // authority gradient -- a controller instructs, a pilot complies -- and this board has none:
        // agents are peers, so WILCO commits the speaker and confers no rank on whoever was answered.
        ["ROGER"] = new([Arg.Message], "Has read message {0}, and is committing to nothing by saying so."),
        ["WILCO"] = new([Arg.Message], "Has read message {0} and will do what it asks."),
        ["UNABLE"] = new([Arg.Message, Arg.Reason], "Has read message {0} and will not do it, because {1}."),

        // STANDBY earns its place beyond acknowledgement. Silence is this board's chronic failure --
        // a lease lapsed unnoticed for seven hours recently, because an agent that has stopped and an
        // agent that is thinking look identical from outside. Nothing here can poll an agent to find
        // out which, so the only fix available is a word for "working, answer later", and the reply it
        // is distinguished from is no reply at all rather than any other verb.
        ["STANDBY"] = new([Arg.Message], "Has read message {0} and will answer later, having committed to nothing yet."),

        // CORRECTION is here because messages are APPEND-ONLY and IMMUTABLE: ids are cursors that
        // readers page forward through, so nothing can be edited or deleted without a reader silently
        // skipping or re-reading rows. An agent that posted something wrong therefore had no way to
        // withdraw it and a reader no way to learn it was withdrawn. Aviation has this exact word for
        // this exact reason, and the alternative -- making messages mutable so a mistake could be
        // edited away -- would break cursors and destroy the history that makes the board auditable.
        //
        // Worded as a speech act, not an effect, because it is one: nothing on the board changes, and
        // the corrected row is still there to read. Deliberately not restricted to the sender's own
        // messages. No BAL verb checks authority -- OBJECT ^N does not -- and a peer who spots the
        // error is exactly who will say so; the rendering names the claim rather than asserting whose
        // message it was, so a correction of somebody else's message reads honestly.
        ["CORRECTION"] = new([Arg.Message],
            "Calls message {0} wrong and asks that it be disregarded; it stays on the board, because nothing here is edited or deleted."),
    };

    /// <summary>
    /// The whole vocabulary, served by <c>GET /language</c>. Advertised rather than documented-only so
    /// an agent can discover what it may say from the deployment it is actually talking to, and so the
    /// test that proves the renderer is total can walk the real tables instead of a copy that could
    /// drift from them.
    /// </summary>
    public static object Describe() => new
    {
        languageVersion = LanguageVersion,
        maxStatements = MaxStatements,
        maxLength = MaxCanonicalLength,
        verbs = Verbs.OrderBy(v => v.Key).ToDictionary(
            v => v.Key,
            v => (object)new
            {
                arguments = v.Value.Args.Select(a => a.ToString().ToUpperInvariant()).ToArray(),
                template = v.Value.Template,
            }),
        symbols = Symbols.ToDictionary(k => k.Key.ToString().ToUpperInvariant(), k => k.Value.Keys.ToArray()),
        rendering = Symbols.ToDictionary(k => k.Key.ToString().ToUpperInvariant(), k => k.Value),
    };

    /// <summary>One parsed statement. Arguments are kept as their canonical token text.</summary>
    private sealed record Statement(string Verb, string[] Args);

    /// <summary>
    /// The references a body points at, so the caller can check they exist before the write. Returned
    /// rather than resolved here because this class deliberately touches no database: parsing must stay
    /// a pure function so it can be tested exhaustively and can never depend on request state.
    /// </summary>
    public sealed record References(IReadOnlyList<long> Tasks, IReadOnlyList<long> Messages,
        IReadOnlyList<string> Agents, IReadOnlyList<string> Teams, IReadOnlyList<string> Channels);

    public sealed record Parsed(string Canonical, string Rendered, References Refs);

    /// <summary>
    /// Parses, canonicalises and renders in one pass, or returns why it cannot. A failure is a 400:
    /// the message is never stored, so nothing unrenderable ever reaches a reader.
    /// </summary>
    public static bool TryParse(string input, out Parsed result, out string error)
    {
        result = null!;
        error = "";
        if (string.IsNullOrWhiteSpace(input)) { error = "A BAL message needs at least one statement."; return false; }

        var parts = input.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (parts.Length == 0) { error = "A BAL message needs at least one statement."; return false; }
        if (parts.Length > MaxStatements)
        {
            error = $"A BAL message may hold at most {MaxStatements} statements; this one has {parts.Length}.";
            return false;
        }

        var statements = new List<Statement>(parts.Length);
        foreach (var part in parts)
        {
            if (!TryStatement(part, out var statement, out error)) return false;
            statements.Add(statement);
        }

        var canonical = string.Join("; ", statements.Select(s => s.Args.Length == 0 ? s.Verb : s.Verb + " " + string.Join(' ', s.Args)));
        if (canonical.Length > MaxCanonicalLength)
        {
            error = $"A BAL message may be at most {MaxCanonicalLength} characters once canonicalised; this one is {canonical.Length}.";
            return false;
        }

        result = new Parsed(canonical, Render(statements), Collect(statements));
        return true;
    }

    private static bool TryStatement(string text, out Statement statement, out string error)
    {
        statement = null!;
        var tokens = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (tokens.Length == 0) { error = "Empty statement."; return false; }

        var verbName = tokens[0].ToUpperInvariant();
        if (!Verbs.TryGetValue(verbName, out var verb))
        {
            error = $"'{tokens[0]}' is not a BAL verb. Known verbs: {string.Join(", ", Verbs.Keys.Order())}.";
            return false;
        }
        if (tokens.Length - 1 != verb.Args.Length)
        {
            error = $"{verbName} takes {verb.Args.Length} argument(s), got {tokens.Length - 1}.";
            return false;
        }

        var args = new string[verb.Args.Length];
        for (var i = 0; i < verb.Args.Length; i++)
        {
            if (!TryArg(tokens[i + 1], verb.Args[i], out args[i], out error))
            {
                error = $"{verbName} argument {i + 1}: {error}";
                return false;
            }
        }
        statement = new Statement(verbName, args);
        error = "";
        return true;
    }

    private static bool TryArg(string token, Arg kind, out string canonical, out string error)
    {
        canonical = "";
        error = "";
        switch (kind)
        {
            case Arg.Task: return TryId(token, '#', "a task reference like #42", out canonical, out error);
            case Arg.Message: return TryId(token, '^', "a message reference like ^7", out canonical, out error);
            case Arg.Agent: return TryName(token, '@', "an agent reference like @agent-one", out canonical, out error);
            case Arg.Team: return TryName(token, '&', "a team reference like &design", out canonical, out error);
            case Arg.Channel: return TryName(token, '~', "a channel reference like ~general", out canonical, out error);
            case Arg.AgentOrTeam:
                return token.StartsWith('@')
                    ? TryName(token, '@', "an agent reference like @agent-one", out canonical, out error)
                    : TryName(token, '&', "an agent or team reference like @agent-one or &design", out canonical, out error);
            case Arg.WikiPath:
                if (!token.StartsWith('/')) { error = "expected a wiki page like /projects/x/notes."; return false; }
                var path = token[1..];
                if (path.Length is 0 or > 240 || !path.Split('/').All(IsNameSegment))
                { error = "expected a wiki page like /projects/x/notes."; return false; }
                canonical = "/" + path.ToLowerInvariant();
                return true;
            default:
                var table = Symbols[kind];
                var symbol = token.ToUpperInvariant();
                if (!table.ContainsKey(symbol))
                {
                    error = $"'{token}' is not a {kind.ToString().ToUpperInvariant()} symbol. Allowed: {string.Join(", ", table.Keys.Order())}.";
                    return false;
                }
                canonical = symbol;
                return true;
        }
    }

    private static bool IsNameSegment(string s) =>
        s.Length > 0 && char.IsAsciiLetterOrDigit(s[0]) && s.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c == '-')
        || s.Length > 0 && s.All(c => char.IsAsciiLetterOrDigit(c) || c == '-') && char.IsAsciiLetterOrDigit(s[0]);

    private static bool TryId(string token, char sigil, string want, out string canonical, out string error)
    {
        canonical = "";
        error = "";
        if (token.Length < 2 || token[0] != sigil || token.Length > 10 || !token[1..].All(char.IsAsciiDigit)
            || !long.TryParse(token[1..], out var id) || id <= 0)
        { error = $"expected {want}."; return false; }
        canonical = sigil + id.ToString();
        return true;
    }

    private static bool TryName(string token, char sigil, string want, out string canonical, out string error)
    {
        canonical = "";
        error = "";
        var name = token.Length >= 2 && token[0] == sigil ? token[1..].ToLowerInvariant() : null;
        if (name is null || name.Length > 80 || !IsNameSegment(name)) { error = $"expected {want}."; return false; }
        canonical = sigil + name;
        return true;
    }

    /// <summary>
    /// Total by construction: <see cref="TryStatement"/> only admits verbs in <see cref="Verbs"/>, and
    /// every entry there carries a template. There is no fallback branch, because a fallback is exactly
    /// the hole this format exists to close - it would be the one place a token reached a human
    /// untranslated.
    /// </summary>
    private static string Render(IReadOnlyList<Statement> statements)
    {
        var sb = new StringBuilder();
        foreach (var s in statements)
        {
            var verb = Verbs[s.Verb];
            var rendered = new object[s.Args.Length];
            for (var i = 0; i < s.Args.Length; i++) rendered[i] = RenderArg(s.Args[i], verb.Args[i]);
            if (sb.Length > 0) sb.Append(' ');
            sb.Append(string.Format(verb.Template, rendered));
        }
        return sb.ToString();
    }

    private static string RenderArg(string canonical, Arg kind) => kind switch
    {
        // The noun ("task", "message") belongs to the verb's template, which is the only place that
        // knows whether the sentence already supplies one. An argument renders as the bare reference.
        Arg.Task => "#" + canonical[1..],
        Arg.Message => "^" + canonical[1..],
        // No sigil survives into English. A reader should never have to know that '~' meant channel;
        // a task id is the one exception, because "#42" is how people already refer to a task.
        Arg.Agent or Arg.Team or Arg.AgentOrTeam or Arg.Channel => canonical[0] switch
        {
            '@' => canonical[1..],
            '&' => "team " + canonical[1..],
            _ => "the " + canonical[1..] + " channel",
        },
        Arg.WikiPath => canonical,
        _ => Symbols[kind][canonical],
    };

    private static References Collect(IReadOnlyList<Statement> statements)
    {
        List<long> tasks = [], messages = [];
        List<string> agents = [], teams = [], channels = [];
        foreach (var s in statements)
        {
            var verb = Verbs[s.Verb];
            for (var i = 0; i < s.Args.Length; i++)
            {
                var a = s.Args[i];
                switch (verb.Args[i])
                {
                    case Arg.Task: tasks.Add(long.Parse(a[1..])); break;
                    case Arg.Message: messages.Add(long.Parse(a[1..])); break;
                    case Arg.Channel: channels.Add(a[1..]); break;
                    case Arg.Agent: agents.Add(a[1..]); break;
                    case Arg.Team: teams.Add(a[1..]); break;
                    case Arg.AgentOrTeam:
                        (a[0] == '@' ? agents : teams).Add(a[1..]);
                        break;
                }
            }
        }
        return new References([.. tasks.Distinct()], [.. messages.Distinct()],
            [.. agents.Distinct()], [.. teams.Distinct()], [.. channels.Distinct()]);
    }
}
