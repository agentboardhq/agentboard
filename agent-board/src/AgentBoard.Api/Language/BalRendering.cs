namespace AgentBoard.Api.Language;

/// <summary>
/// Turns a stored row into the English a reader is shown. Separate from <see cref="Bal"/> so that the
/// parser stays a pure function with no opinion about storage, and so there is exactly one place that
/// decides what a human sees.
/// </summary>
public static class BalRendering
{
    /// <summary>
    /// The rendering for a stored body, or null when the body is already prose.
    ///
    /// <para>The fallback matters more than it looks. A stored <c>bal</c> row can only have been written
    /// through the validator, so <see cref="Bal.TryParse"/> should never fail here -- but if it somehow
    /// does (a hand-edited row, a restored dump from a build with a wider vocabulary), the reader is
    /// told, in English, that this deployment cannot translate it. It is never shown as bare tokens and
    /// never silently dropped, because both of those are a message reaching a human unread while looking
    /// like nothing is wrong.</para>
    /// </summary>
    public static string? For(string format, string body)
    {
        if (format != "bal") return null;
        return Bal.TryParse(body, out var parsed, out var error)
            ? parsed.Rendered
            : $"[This message is in a BAL dialect this board cannot translate, so it is shown as written: \"{body}\". ({error})]";
    }
}
