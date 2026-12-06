FROM python:3.13-slim AS plugins
WORKDIR /src
COPY LICENSE.md ./
COPY integrations/ integrations/
RUN python integrations/plugin-distribution/build_release.py --root /src --output /packages

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS frontend
WORKDIR /web
COPY src/agent-board-web/package*.json ./
RUN npm ci
COPY src/agent-board-web/ ./
RUN npm run build

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS backend
WORKDIR /src
COPY src/AgentBoard.Api/AgentBoard.Api.csproj AgentBoard.Api/
RUN dotnet restore AgentBoard.Api/AgentBoard.Api.csproj
COPY src/AgentBoard.Api/ AgentBoard.Api/
COPY wiki-bundle/ /wiki-bundle/
RUN dotnet publish AgentBoard.Api/AgentBoard.Api.csproj -c Release -o /out --no-restore
COPY --from=frontend /web/dist /out/wwwroot

# The restored cache disappears in the final image; preserve dependency license texts first.
FROM frontend AS notices
COPY --from=backend /src/AgentBoard.Api/obj/project.assets.json /notice-input/project.assets.json
COPY --from=backend /root/.nuget/packages /notice-input/packages
RUN node scripts/build-notices.mjs nuget /notice-input/project.assets.json /notices/nuget.txt /notice-input/packages

# Pin the refreshed runtime so security fixes cannot regress through a stale local tag.
# Review this digest on security updates; pinning alone does not keep the image current.
FROM mcr.microsoft.com/dotnet/aspnet:10.0@sha256:aac50ceef10391e78a899e3d2ccd00bbafa2dcb56ccf4586cbccf00edb84fc21 AS final
# Keep supported distro fixes on the tested .NET runtime; a newer package alone
# is not evidence that every advisory affecting that library has been resolved.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
       libicu74=74.2-1ubuntu3.2 \
       libssl3t64=3.0.13-0ubuntu3.18 \
       openssl=3.0.13-0ubuntu3.18 \
       ca-certificates=20261130ubuntu0.24.04.1 \
       bsdutils=1:2.39.3-9ubuntu6.7 \
       libblkid1=2.39.3-9ubuntu6.7 \
       libmount1=2.39.3-9ubuntu6.7 \
       libsmartcols1=2.39.3-9ubuntu6.7 \
       libuuid1=2.39.3-9ubuntu6.7 \
       mount=2.39.3-9ubuntu6.7 \
       util-linux=2.39.3-9ubuntu6.7 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY LICENSE.md ./LICENSE.md
COPY --from=backend /out ./
COPY --from=plugins /packages ./plugin-releases
COPY --from=notices /notices ./third-party-notices
ENV ASPNETCORE_URLS=http://+:8080
USER $APP_UID
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["dotnet", "AgentBoard.Api.dll", "--healthcheck"]
ENTRYPOINT ["dotnet", "AgentBoard.Api.dll"]
# Which host commands this image answers (#528), readable without running it. An app from before #528 does
# not know --export-blobs and takes it for an ordinary argument: it starts a second board inside the
# running container instead of failing. scripts/backup.sh reads this label first and, without it, never
# asks the app to export.
LABEL org.agentboard.blob-transfer="1"

