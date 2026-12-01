namespace AgentBoard.Api.Insights;

/// <summary>
/// The board's token arithmetic, in one place.
///
/// There is no tokenizer here and none is wanted: shipping one would mean pinning a vocabulary that
/// only matches one model family, and it would still be wrong for every other agent reading the
/// board. So the estimate is derived from a character count with a fixed divisor, and the character
/// count travels with it in <see cref="TokenEstimate"/> so a consumer that knows better can rescale
/// instead of guessing what was counted.
///
/// The divisor is the usual rough figure for English prose. It is optimistic for what actually
/// lives here: Markdown punctuation, fenced code, JSON, UUIDs, agent ids and file paths all
/// tokenize worse than prose, often nearer 3 characters per token, while long runs of ordinary
/// sentences do better than 4. Treat these numbers as an order of magnitude, not a bill.
///
/// Only content characters are counted -- message bodies and page Markdown. The framing an agent
/// actually pays for (sender, channel, timestamps, ids, the JSON envelope, the harness's own
/// prompt) is not counted, so a real catch-up read costs more than any figure reported here,
/// typically by a few dozen tokens per message.
/// </summary>
public static class Tokens
{
    public const double CharactersPerToken = 4.0;

    public static long Estimate(long characters) => (long)Math.Ceiling(characters / CharactersPerToken);
}

/// <summary>
/// A quantity of board content. Both halves are always reported: <paramref name="Characters"/> is
/// measured, <paramref name="EstimatedTokens"/> is inferred.
/// </summary>
public sealed record TokenEstimate(long Characters, long EstimatedTokens)
{
    public static TokenEstimate Of(long characters) => new(characters, Tokens.Estimate(characters));

    public static TokenEstimate operator +(TokenEstimate a, TokenEstimate b) => Of(a.Characters + b.Characters);
}

/// <summary>
/// How the numbers in this response were produced, restated in the payload so a dashboard never has
/// to hardcode the ratio or explain the method itself.
/// </summary>
public sealed record TokenMethod(double CharactersPerToken, string Basis, string Caveat)
{
    public static readonly TokenMethod Default = new(
        Tokens.CharactersPerToken,
        "Estimated as ceil(characters / charactersPerToken) over message bodies and the latest revision of each live wiki page. Characters are reported alongside every estimate; rescale them if you know the tokenizer.",
        "An estimate, not a measurement. Real counts vary by model and by content: Markdown, code blocks, identifiers and UUIDs tokenize worse than prose. Message and page framing (sender, ids, timestamps, JSON envelope) is not counted, so a real read costs more. Where agents report their own usage, `reported` carries the measured totals beside this estimate along with the fraction of writes they cover; the two answer different questions and neither replaces the other.");
}
