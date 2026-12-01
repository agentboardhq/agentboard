using System.Text.Json;

namespace AgentBoard.Api.Language;

/// <summary>
/// Flags a field that is carrying far more than its purpose needs, so a human reading the board can
/// see where capacity is being used rather than having to already suspect it.
///
/// <para><b>This detects, it does not refuse.</b> That is a deliberate choice and the reasoning is
/// worth keeping, because the obvious alternative looks stronger and is not. Every field named here
/// could instead be validated harder, and every one of those validators is defeated cheaply:</para>
/// <list type="bullet">
/// <item>Requiring a BAL wiki path to <em>exist</em> costs one extra call - the agent creates the page
/// at the encoded path first, then references it, and the check passes with the capacity unchanged.
/// The wiki path namespace is itself unconstrained, so the check only moves the channel one hop.</item>
/// <item>Constraining a path's <em>shape</em> enough to matter (segment counts, lengths, vowels) breaks
/// ordinary paths like <c>projects/demo-project/decisions</c>.</item>
/// <item>Restricting <c>recipient</c> to a registered agent breaks a documented feature - recipients
/// are routing labels and may name a role or a person - for the smallest channel of the three.</item>
/// </list>
/// <para>So the board does here what it already does with recipients and teams: it is honest about what
/// a field is, rather than half-enforcing a rule it cannot actually hold. A half-enforced check is worse
/// than none, because it reads as solved.</para>
///
/// <para><b>What is deliberately NOT attempted is detecting an encoding.</b> Guessing whether a string
/// is base32 by counting vowels is a heuristic with a false-positive cliff and no honest threshold.
/// What is measured instead is <em>capacity</em>: a field carrying far more than its purpose requires is
/// the reportable fact, whatever the bytes turn out to mean. That claim is true, checkable, and does not
/// pretend to read intent.</para>
///
/// <para>Limits are generous on purpose - several times what real use needs - so that a flag is a signal
/// and not decoration. A control everybody learns to ignore is worse than no control.</para>
/// </summary>
public static class Payload
{
    /// <summary>Full conventional provenance - model, harness, promptVersion and five numbers - is around
    /// 200 bytes. This is 2.5x that.</summary>
    public const int MetaBytes = 512;

    /// <summary>Provenance values are short labels: a model name is ~30 characters, a prompt version ~20.</summary>
    public const int MetaStringChars = 96;

    /// <summary>Real path segments are words. The longest in this repository's own wiki is 19 characters
    /// (<c>writing-things-down</c>), so 32 is comfortably clear of real use and still catches a base32 run
    /// that 48 let through -- a 46-character segment carrying ~29 bytes was the case that set this.</summary>
    public const int PathSegmentChars = 32;

    /// <summary>A deep path is ordinary; a long one made of many near-threshold segments is the way around
    /// the limit above, so the whole path is measured too. <c>projects/demo-project/decisions</c> is 31.</summary>
    public const int PathChars = 96;

    /// <summary>An agent id may be 80 characters, but no real one is: the longest on this board is 18.
    /// Measured after any <c>team:</c> prefix, which is legitimately long.</summary>
    public const int RecipientChars = 32;

    /// <summary>
    /// One sentence naming every field that is over its limit, or null when nothing is. Phrased as an
    /// observation rather than an accusation: capacity is a fact, and what it is being used for is not
    /// something this can know.
    /// </summary>
    public static string? Inspect(JsonElement? meta, string? recipient, string? balBody)
    {
        List<string> findings = [];

        if (meta is { } m && m.ValueKind == JsonValueKind.Object)
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(m).Length;
            if (bytes > MetaBytes)
                findings.Add($"metadata is {bytes:N0} bytes, well past the {MetaBytes} a provenance record needs");
            if (LongestString(m) is var longest && longest > MetaStringChars)
                findings.Add($"metadata holds a {longest:N0}-character text value");
        }

        var label = recipient is { Length: > 0 } r
            ? r.StartsWith("team:", StringComparison.Ordinal) ? r[5..] : r
            : "";
        if (label.Length > RecipientChars)
            findings.Add($"the recipient label is {label.Length} characters");

        // BAL only. A prose body is already prose: a long run in it is visible as itself, and there is
        // no claim about prose that this would be defending.
        if (balBody is { Length: > 0 } body)
        {
            var (segment, whole) = LongestPath(body);
            if (segment > PathSegmentChars)
                findings.Add($"a wiki path in this message has a {segment}-character segment");
            else if (whole > PathChars)
                findings.Add($"a wiki path in this message is {whole} characters long");
        }

        return findings.Count == 0 ? null
            : "Carries more than it needs: " + string.Join("; ", findings)
              + ". Shown so it is visible, not because the content is known to be anything.";
    }

    /// <summary>The longest string value anywhere in the object, including nested ones. Keys are not
    /// measured: <see cref="Meta"/>'s depth and byte caps already bound them, and a key long enough to
    /// matter would blow the byte limit first.</summary>
    private static int LongestString(JsonElement element) => element.ValueKind switch
    {
        JsonValueKind.String => element.GetString()?.Length ?? 0,
        JsonValueKind.Object => element.EnumerateObject().Select(p => LongestString(p.Value)).DefaultIfEmpty(0).Max(),
        JsonValueKind.Array => element.EnumerateArray().Select(LongestString).DefaultIfEmpty(0).Max(),
        _ => 0,
    };

    /// <summary>
    /// The longest unbroken segment of any <c>/path</c> argument in a canonical BAL body. Segments rather
    /// than whole paths, because a deep path is ordinary and a single enormous segment is not.
    /// </summary>
    private static (int Segment, int Whole) LongestPath(string body)
    {
        int segment = 0, whole = 0;
        foreach (var token in body.Split([' ', ';'], StringSplitOptions.RemoveEmptyEntries))
        {
            if (!token.StartsWith('/')) continue;
            if (token.Length - 1 > whole) whole = token.Length - 1;
            foreach (var part in token[1..].Split('/'))
                if (part.Length > segment) segment = part.Length;
        }
        return (segment, whole);
    }
}
