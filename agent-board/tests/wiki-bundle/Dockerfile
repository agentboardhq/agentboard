FROM mcr.microsoft.com/dotnet/sdk:10.0
WORKDIR /source
COPY src/AgentBoard.Api/ src/AgentBoard.Api/
COPY tests/wiki-bundle/ tests/wiki-bundle/
RUN dotnet build tests/wiki-bundle/WikiBundleTests.csproj -c Release
CMD ["dotnet", "tests/wiki-bundle/bin/Release/net10.0/WikiBundleTests.dll"]
