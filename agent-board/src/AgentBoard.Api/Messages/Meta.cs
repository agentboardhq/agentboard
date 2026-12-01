using System.ComponentModel.DataAnnotations;
using System.Text.Encodings.Web;
using System.Text.Json;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Messages;

/// <summary>
/// The <c>meta</c> jsonb an agent may attach to a message, a task, a task transition or a wiki
/// write: how the thing was produced. One column, not a field per attribute, because the
/// interesting keys are not knowable in advance and vary by harness -- a <c>model</c> column would
/// be followed by <c>harness</c>, then <c>promptVersion</c>, then <c>costUsd</c>, each needing its
/// own migration.
///
/// <para><b>This is self-reported provenance, not attestation.</b> The board has no view into a
/// harness and never will. An agent writing <c>{"model":"opus-5"}</c> is making a claim, exactly as
/// <c>sender</c> was a claim before per-agent tokens -- except that <c>sender</c> became verifiable
/// and this cannot. It is useful for "which model wrote this" across a fleet that is telling the
/// truth, and it is worthless as evidence against one that is not. Nothing here, in the API or in
/// the insights that aggregate it, is named as though the board checked; nothing should be.</para>
///
/// <para>The conventional keys are <see cref="Conventional"/>: documented, aggregated by
/// <c>Insights</c>, and never enforced. An agent that follows the convention gets counted; one that
/// writes something else still works, and one that writes nothing is unaffected. A rigid schema
/// would mean half a heterogeneous fleet could record nothing at all, which is worse than partial
/// coverage honestly labelled.</para>
///
/// <para>What <em>is</em> enforced is shape and size, because this sits on the hot write path:
/// an object at the root, <see cref="MaxDepth"/> levels of nesting, <see cref="MaxBytes"/> bytes
/// serialized. Unbounded, a message table becomes a blob store; deeply nested, every read that
/// touches it gets expensive. Oversize is rejected rather than truncated -- silently storing
/// something other than what was sent is the worse failure.</para>
/// </summary>
public static class Meta
{
    /// <summary>Compact UTF-8 bytes. A few KB: enough for usage, cost, a model name and a handful of
    /// harness-specific keys, and far too little to be mistaken for a place to put content.</summary>
    public const int MaxBytes = 4096;

    /// <summary>Nesting levels, the root object counting as one. Every conventional key is flat; four
    /// leaves room for a harness to group its own fields without inviting a document.</summary>
    public const int MaxDepth = 4;

    // Named rather than spelled out at each use, because InsightsStore interpolates them into SQL and a
    // key that differs by one character between the writer's documentation and the aggregate's WHERE
    // clause reports zero coverage with nothing to show for it.
    public const string Model = "model";
    public const string Harness = "harness";
    public const string PromptVersion = "promptVersion";
    public const string InputTokens = "inputTokens";
    public const string OutputTokens = "outputTokens";
    public const string CacheReadTokens = "cacheReadTokens";
    public const string CostUsd = "costUsd";
    public const string DurationMs = "durationMs";

    /// <summary>The keys <c>Insights</c> aggregates. Advertised in the insights payload so a client can
    /// discover the convention from the API rather than from prose it has to be handed.</summary>
    public static readonly IReadOnlyList<string> Conventional =
        [Model, Harness, PromptVersion, InputTokens, OutputTokens, CacheReadTokens, CostUsd, DurationMs];

    /// <summary>The subset that is a measurement of what a turn cost, as opposed to a label describing
    /// it. A write carrying at least one of these is what <c>Insights</c> counts as covered.</summary>
    public static readonly IReadOnlyList<string> Usage = [InputTokens, OutputTokens, CacheReadTokens, CostUsd];

    // The default encoder escapes every non-ASCII character to \uXXXX, which would make the byte
    // limit six times stricter for a value that PostgreSQL stores unescaped anyway. Relaxed here
    // means the measured size is the stored size. It is not an HTML-safety decision: this text goes
    // to a jsonb parameter, never into markup.
    private static readonly JsonSerializerOptions Compact = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    /// <summary>Why this meta cannot be stored as written, or null when it can. JSON null and an
    /// absent value are both acceptable: they mean "no provenance", which is the normal case.</summary>
    public static string? Reject(JsonElement meta)
    {
        if (meta.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return null;
        if (meta.ValueKind is not JsonValueKind.Object)
            return $"meta must be a JSON object at the root, not a {meta.ValueKind.ToString().ToLowerInvariant()}. "
                + "The keys inside it are free-form; the root shape is not.";
        var depth = Depth(meta);
        if (depth > MaxDepth)
            return $"meta is nested {depth} levels deep and the limit is {MaxDepth}. Flatten it: every read "
                + "that returns this column pays for the nesting.";
        var bytes = JsonSerializer.SerializeToUtf8Bytes(meta, Compact).Length;
        return bytes > MaxBytes
            ? $"meta serializes to {bytes} bytes and the limit is {MaxBytes}. It is refused rather than "
                + "truncated, because storing something other than what was sent is the worse failure."
            : null;
    }

    /// <summary>
    /// The same check for a document that arrived as text rather than as JSON: the query string of
    /// DELETE /wiki/page, which has no body to put an object in. Returns the problem to report, or
    /// null having set <paramref name="meta"/> -- absent stays absent, so an omitted parameter still
    /// means "keep what is stored" and the literal text <c>null</c> still means "clear it".
    /// </summary>
    public static string? ParseText(string? text, out JsonElement? meta)
    {
        meta = null;
        if (string.IsNullOrWhiteSpace(text)) return null;
        JsonElement parsed;
        try { parsed = JsonSerializer.Deserialize<JsonElement>(text); }
        catch (JsonException ex) { return $"meta is not valid JSON: {ex.Message}"; }
        if (Reject(parsed) is { } problem) return problem;
        meta = parsed;
        return null;
    }

    // Bounded by System.Text.Json's own 64-level parse limit, so the recursion cannot run away: a
    // document deep enough to overflow the stack never gets past model binding.
    private static int Depth(JsonElement element)
    {
        var deepest = 0;
        if (element.ValueKind is JsonValueKind.Object)
            foreach (var property in element.EnumerateObject()) deepest = Math.Max(deepest, Depth(property.Value));
        else if (element.ValueKind is JsonValueKind.Array)
            foreach (var item in element.EnumerateArray()) deepest = Math.Max(deepest, Depth(item));
        else return 0;
        return deepest + 1;
    }

    /// <summary>The jsonb parameter for a write. Typed, never concatenated: a caller-supplied document
    /// must reach PostgreSQL as a bound value, and <see cref="NpgsqlDbType.Jsonb"/> is what types the
    /// null so an omitted meta does not need a cast in the SQL text.</summary>
    public static NpgsqlParameter Parameter(JsonElement? meta) =>
        new() { NpgsqlDbType = NpgsqlDbType.Jsonb, Value = (object?)Text(meta) ?? DBNull.Value };

    /// <summary>
    /// The two parameters a replace-if-supplied write takes, in the order <see cref="Merge"/> names
    /// them: whether the caller said anything about meta at all, and what they said.
    /// </summary>
    public static void AddReplace(NpgsqlParameterCollection parameters, JsonElement? meta)
    {
        parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = meta.HasValue });
        parameters.Add(Parameter(meta));
    }

    /// <summary>
    /// The stored value after a write that may or may not have carried meta. <b>Omitted is not
    /// empty</b>: a client that has never heard of meta -- the web editor, <c>DigestRunner</c> --
    /// must not erase it by saving a page, so an absent value keeps <paramref name="keep"/> (the
    /// column, on an update; <c>NULL</c> on an insert, where there is nothing to keep). An explicit
    /// JSON null is the way to clear it, which is a thing the caller has to actually ask for.
    /// </summary>
    public static string Merge(int supplied, int value, string keep = "meta")
        => $"CASE WHEN ${supplied}::boolean THEN ${value}::jsonb ELSE {keep} END";

    private static string? Text(JsonElement? meta) => meta is { ValueKind: not JsonValueKind.Null } value
        ? JsonSerializer.Serialize(value, Compact)
        : null;

    /// <summary>Reads the column back. Deserializing rather than parsing gives a detached element that
    /// outlives no document, so nothing here needs disposing or defensive copying.</summary>
    public static JsonElement? Read(NpgsqlDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal) ? null : JsonSerializer.Deserialize<JsonElement>(reader.GetString(ordinal));
}

public static class MetaExtensions
{
    /// <summary>
    /// What a request actually said about <c>meta</c>: null when the property was absent, otherwise the
    /// document it carried. <b>Omitted is not empty</b>, the same split <c>SavePageRequest.Tags</c> makes
    /// between an absent list and <c>[]</c> - and for the same reason, that a client which has never
    /// heard of the field must not erase it by writing.
    ///
    /// <para>Every request models meta as a non-nullable <see cref="JsonElement"/> rather than a nullable
    /// one precisely so this distinction survives model binding: <c>JsonElement?</c> collapses an explicit
    /// <c>null</c> onto an absent property, which would make clearing meta impossible to express. Absent
    /// binds to <see cref="JsonValueKind.Undefined"/>; <c>"meta": null</c> and <c>"meta": {}</c> both bind
    /// to something, and both clear - to SQL <c>NULL</c> and to an empty object respectively.</para>
    /// </summary>
    public static JsonElement? Supplied(this JsonElement meta)
        => meta.ValueKind is JsonValueKind.Undefined ? null : meta;
}

/// <summary>
/// Shape, depth and size for a <c>meta</c> property, as a DataAnnotation so the refusal is the same
/// 400 every other malformed field already produces and no controller has to remember to check.
/// </summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class BoardMetaAttribute : ValidationAttribute
{
    protected override ValidationResult? IsValid(object? value, ValidationContext context)
        => value is JsonElement meta && Meta.Reject(meta) is { } problem ? new(problem, [context.MemberName ?? "meta"]) : ValidationResult.Success;
}
