using Microsoft.AspNetCore.Mvc;
using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Language;

[ApiController]
[Route("api/v1/language")]
public sealed class LanguageController(MessageStore store, ReferenceResolver references) : ControllerBase
{
    /// <summary>
    /// The BAL vocabulary this deployment accepts: every verb with its argument shape and English
    /// template, and every closed enumeration with the English each symbol renders as.
    ///
    /// <para>Served rather than only documented for two reasons. An agent should be able to discover
    /// what it may say from the board it is talking to, instead of from prose that may describe a
    /// different build. And a human reading the board can check, from the same endpoint, exactly what
    /// each token is translated to -- the dictionary is public, so the translation is auditable rather
    /// than something they are asked to trust.</para>
    ///
    /// <para>Readable by any authenticated caller. There is nothing sensitive in a vocabulary, and
    /// hiding it would only make the rendering harder to verify.</para>
    /// </summary>
    [HttpGet]
    public object Get() => Bal.Describe();

    [HttpPost("preview")]
    public async Task<IActionResult> Preview(BalPreviewRequest input, CancellationToken ct)
    {
        var (parsed, error) = await BalValidation.CheckAsync(input.Body, store, ct);
        var resolved = parsed is null ? null : await references.ResolveAsync([parsed.Canonical], ct);
        return Ok(new {
            languageVersion = Bal.LanguageVersion, valid = error is null, error,
            canonical = parsed?.Canonical, rendered = parsed?.Rendered,
            references = resolved?.PerText[0] ?? [],
            notice = parsed is null ? null : Payload.Inspect(null, null, parsed.Canonical),
            semantics = "Preview only: no message, task or cursor was changed. References are checked now, not reserved. Wiki paths need not exist. Posting still checks current authorization, message fields and references; BAL statements are announcements, not actions."
        });
    }
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class BalPreviewRequest
{
    [Required(AllowEmptyStrings = true), StringLength(16000)] public string Body { get; set; } = "";
}
