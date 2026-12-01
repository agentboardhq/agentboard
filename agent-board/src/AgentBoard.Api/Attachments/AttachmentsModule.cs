using Minio;

namespace AgentBoard.Api.Attachments;

public static class AttachmentsModule
{
    /// <summary>
    /// The object store client and the two stores around it.
    ///
    /// Registered unconditionally even when `Board:Blobs` is unset, so the board starts and serves
    /// everything else. An unreachable or unconfigured store fails the attachment routes and nothing
    /// besides -- the alternative, refusing to boot, would make one feature able to take the whole
    /// board down, including the audit trail somebody would be reading to find out why.
    ///
    /// <para><b>The client is <see cref="Lazy{T}"/> because building one THROWS on absent credentials</b>,
    /// and where that throw lands decides what an operator sees. Registered directly, it is raised while
    /// the controller is being constructed -- before any line of the action runs, so no handler inside
    /// the action can catch it, and a board deployed without its store answers every upload with an
    /// unhandled 500 naming nothing. That is not hypothetical: it is what this did, found by standing a
    /// board up with no `blobs` service and trying. Deferring the build to first use moves the failure
    /// inside the call the controller already wraps, which is the difference between a stack trace in a
    /// log and a 503 that says the store is not configured.</para>
    ///
    /// <para><c>PublicationOnly</c> so a failed build is NOT cached. The default mode remembers the
    /// exception forever, which is right for a permanent misconfiguration and wrong for everything else:
    /// it would make a board that briefly resolved its store wrongly stay broken until somebody
    /// restarted it, and "have you restarted it" is the diagnosis nobody should need.</para>
    /// </summary>
    public static IServiceCollection AddAttachments(this IServiceCollection services, IConfiguration configuration)
    {
        var options = configuration.GetSection("Board:Blobs").Get<BlobOptions>() ?? new BlobOptions();
        services.AddSingleton(options);
        services.AddSingleton(_ => new Lazy<IMinioClient>(() => new MinioClient()
            .WithEndpoint(new Uri(string.IsNullOrWhiteSpace(options.Endpoint) ? "http://blobs:9000" : options.Endpoint))
            .WithCredentials(options.AccessKey, options.SecretKey)
            .Build(), LazyThreadSafetyMode.PublicationOnly));
        services.AddSingleton<BlobStore>();
        services.AddSingleton<AttachmentStore>();
        return services;
    }
}
