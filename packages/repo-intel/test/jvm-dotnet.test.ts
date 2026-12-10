import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepo, buildSymbolIndex } from "../src/index.ts";

function repo(files: Record<string, string>): string {
  const ws = join(mkdtempSync(join(tmpdir(), "sf-jvm-")), "workspace");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, p)), { recursive: true });
    writeFileSync(join(ws, p), c);
  }
  execFileSync("git", ["init", "-q"], { cwd: ws });
  return ws;
}
const linux = { toolDir: "/tools", platform: "linux" as const, uv: false };
const cmds = (ws: string) => analyzeRepo(ws, linux).commands.map((c) => `${c.id}: ${c.command}`);

describe("Java and .NET projects", () => {
  it("Maven: offline build/test from a dependency cache filled by the install step; wrapper preferred", () => {
    const ws = repo({ "pom.xml": "<project></project>", mvnw: "", "src/main/java/App.java": "class App {}" });
    expect(cmds(ws)).toEqual([
      'install: ./mvnw -B -q -Dmaven.repo.local="/tools/m2" -DskipTests test-compile dependency:resolve',
      'build: ./mvnw -B -q -Dmaven.repo.local="/tools/m2" -o -DskipTests compile',
      'test: ./mvnw -B -q -Dmaven.repo.local="/tools/m2" -o test',
    ]);
    expect(analyzeRepo(ws, linux).projects).toEqual([{ dir: "", stack: "java-maven" }]);
  });

  it("a multi-module Maven build is one project at its root, not one per module", () => {
    const ws = repo({ "pom.xml": "<project><modules><module>api</module><module>core</module></modules></project>", "api/pom.xml": "<project/>", "core/pom.xml": "<project/>" });
    expect(analyzeRepo(ws, linux).projects.map((p) => p.dir)).toEqual([""]);
  });

  it("Gradle: wrapper, its own cache, offline checks; subprojects belong to settings.gradle", () => {
    const ws = repo({ "settings.gradle": "include 'app'", "build.gradle": "", gradlew: "", "app/build.gradle": "" });
    const p = analyzeRepo(ws, linux);
    expect(p.projects.map((x) => x.dir)).toEqual([""]);
    expect(p.commands.map((c) => c.command)).toEqual(["./gradlew --no-daemon -q dependencies", "./gradlew --no-daemon --offline -q assemble", "./gradlew --no-daemon --offline -q test"]);
    expect(p.commands[0]).toMatchObject({ stack: "gradle", env: { GRADLE_USER_HOME: "/tools/gradle" } });
  });

  it(".NET: a solution with app and test projects is one project: restore, build, test", () => {
    const ws = repo({
      "Shop.sln": "",
      ".editorconfig": "root = true",
      "src/Shop.Api/Shop.Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
      "tests/Shop.Api.Tests/Shop.Api.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>',
      "src/Shop.Api/Program.cs": "public class Program {}",
    });
    const p = analyzeRepo(ws, linux);
    expect(p.projects).toEqual([{ dir: "", stack: "dotnet" }]);
    expect(p.commands.map((c) => `${c.id}: ${c.command}`)).toEqual([
      "install: dotnet restore",
      "build: dotnet build --no-restore -nologo",
      "test: dotnet test --no-restore -nologo",
      "lint: dotnet format --verify-no-changes --no-restore",
    ]);
    expect(p.commands[0]!.env).toMatchObject({ NUGET_PACKAGES: "/tools/nuget", DOTNET_CLI_TELEMETRY_OPTOUT: "1" });
    expect(p.commands.every((c) => c.stack === "dotnet")).toBe(true);
  });

  it(".NET: a single project without tests gets restore and build only", () => {
    const ws = repo({ "tool/Tool.csproj": "<Project/>", "tool/Main.cs": "class M {}" });
    expect(cmds(ws)).toEqual(["tool:install: dotnet restore", "tool:build: dotnet build --no-restore -nologo"]);
  });

  it("indexes C# and Java symbols", async () => {
    const ws = repo({
      "Orders.cs": "using System.Linq;\nnamespace Shop;\npublic class OrderService {\n  public decimal Total { get; set; }\n  public OrderService() {}\n  public void Cancel(int id) {}\n}\npublic interface IRepo {}\npublic enum Status { Open }\npublic record Line(int Qty);\n",
      "App.java": "import java.util.List;\npublic class App { public void run() {} }\n",
    });
    const idx = await buildSymbolIndex(ws, ["Orders.cs", "App.java"]);
    const cs = idx.files.get("Orders.cs")!;
    expect(cs.defs.map((d) => `${d.kind}:${d.name}`)).toEqual(expect.arrayContaining(["class:OrderService", "method:OrderService", "method:Cancel", "interface:IRepo", "enum:Status", "class:Line"]));
    expect(cs.imports).toEqual(["System.Linq"]);
    expect(idx.files.get("App.java")!.defs.map((d) => `${d.kind}:${d.name}`)).toEqual(["class:App", "method:run"]);
  });
});
