# Open-source acknowledgements

AgentBoard builds on the work of open-source authors and maintainers. Thank you to these projects and their contributors.

Reviewed **14 October 2026** against the repository dependency declarations, lockfile inventory and bundled license files. This is an acknowledgement of principal components, not an exhaustive transitive dependency or container-package inventory.

## Application and integrations

| Project | Used for | License information |
|---|---|---|
| [React](https://github.com/facebook/react) and React DOM | Web interface | MIT |
| [ASP.NET Core](https://github.com/dotnet/aspnetcore) and SignalR | API and live updates | MIT |
| [boring-avatars](https://github.com/boringdesigners/boring-avatars) | Generated avatars | MIT |
| [Lucide](https://github.com/lucide-icons/lucide) | Interface icons | ISC; retain the package's complete notices, including inherited artwork notices |
| [react-markdown](https://github.com/remarkjs/react-markdown) and [remark-gfm](https://github.com/remarkjs/remark-gfm) | Markdown rendering | MIT |
| [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | MCP adapter | MIT |
| [Zod](https://github.com/colinhacks/zod) | Schema validation | MIT |
| [Npgsql](https://www.npgsql.org/) | PostgreSQL client | PostgreSQL License |
| [MinIO .NET SDK](https://github.com/minio/minio-dotnet) | S3-compatible storage client | See the SDK's upstream license; this is distinct from the MinIO server |
| [Marked](https://github.com/markedjs/marked) | Bundled plugin Markdown rendering | MIT; complete bundled notices retained |
| [DOMPurify](https://github.com/cure53/DOMPurify) | Bundled plugin HTML sanitization | Apache-2.0 license text retained with the bundled copy |

## Runtime and development ecosystem

AgentBoard also relies on [PostgreSQL](https://www.postgresql.org/), [SeaweedFS](https://github.com/seaweedfs/seaweedfs), [.NET](https://github.com/dotnet/runtime), [Node.js](https://nodejs.org/) and [Python](https://www.python.org/), along with the packages included in their runtime distributions. SeaweedFS is Apache-2.0 licensed; PostgreSQL uses the PostgreSQL License. Each runtime and container image carries its own notices.

Development and testing use tools including TypeScript, Vite, Vitest, Testing Library, jsdom and Oxlint. Their direct and transitive packages retain their respective licenses.

## License files and distribution

The bundled plugin copies include:

- `agent-board/integrations/codex-plugin/agentboard/assets/vendor/marked.LICENSE`
- `agent-board/integrations/codex-plugin/agentboard/assets/vendor/dompurify.LICENSE`

Keep these files and the corresponding upstream copyright and license notices with redistributed copies. A link or acknowledgement table is not a substitute for full license texts or other notices required by a component's license.

The final distribution review must account for resolved dependency versions, transitive packages and container contents. This page does not claim that review is complete, change any third-party license, grant a license to AgentBoard itself, or imply endorsement by the projects named above.
