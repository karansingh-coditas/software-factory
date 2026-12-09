# Project: AI Software Factory

## 1. Vision

Build an autonomous, AI-powered Software Factory that takes software projects from initial requirements to completed, reviewed, and committed implementations.

The factory should follow a structured engineering philosophy that guides both new and existing software projects through:

**Clarification → Right-Sized Planning → Implementation → Review → Correction → Learning**

The objective is to establish a repeatable software engineering process rather than simply generate code.

The factory should be capable of:

- Understanding new software requirements.
- Analyzing existing codebases before making changes.
- Planning implementations based on task complexity.
- Breaking large changes into smaller, manageable implementation units.
- Implementing changes while maintaining existing architectural conventions.
- Reviewing and validating implementations.
- Identifying and correcting issues through iterative feedback loops.
- Producing meaningful Git commits and pushing completed changes to a remote repository.

## 2. Primary User Journey

The Software Factory should provide a UI through which users can initiate and manage software development tasks.

The expected end-to-end workflow:

**Visit UI → Provide Repository → Clone Repository → Understand → Plan → Implement → Review → Commit → Push**

### Stage 1: Project Initialization

- The user visits the Software Factory UI.
- Provides a Git repository URL.
- The factory clones the repository into its execution environment.
- If the repository contains existing code, the factory begins by understanding the codebase.
- If the repository is empty, the factory treats it as a new software project.

### Stage 2: Repository and Codebase Understanding

For existing repositories, the factory should analyze the project before implementation.

This includes:

- Understanding project structure and technology stack.
- Identifying important modules, components, and dependencies.
- Understanding architectural patterns and coding conventions.
- Identifying existing functionality and relevant implementation details.
- Understanding tests, build processes, and development workflows.
- Identifying constraints that could affect requested changes.

For empty repositories, establish the initial project structure based on the requirements.

### Stage 3: Requirement Clarification and Planning

The factory interprets the user's requirements and determines the most appropriate implementation strategy.

It should:

- Understand the requested feature, modification, or new application.
- Identify dependencies and implementation considerations.
- Determine scope and complexity.
- Break large changes into smaller, logically independent tasks.
- Establish acceptance criteria and validation requirements.

Planning should be right-sized. Small bug fixes should not trigger unnecessarily elaborate planning, while large architectural changes deserve comprehensive planning.

### Stage 4: Implementation

The factory executes the implementation plan.

- Implement changes incrementally.
- Follow existing project conventions and architecture.
- Reuse existing components and utilities wherever appropriate.
- Avoid unnecessary refactoring or unrelated modifications.
- Validate individual implementation units before proceeding.
- Maintain implementation progress and relevant context.

For new projects, establish the foundational architecture and implement the application according to requirements.

### Stage 5: Review and Correction

After implementation, the factory performs a structured review.

This includes:

- Reviewing implementation against original requirements.
- Checking code quality and architectural consistency.
- Running relevant tests, linters, and build validations.
- Identifying regressions and potential issues.
- Correcting failures and repeating validation where necessary.

Implementation should not be considered complete merely because code has been generated.

### Stage 6: Git Commit Preparation

Once implementation passes the required validation checks, the factory prepares Git commits.

Commit strategy should depend on the size and logical structure of the changes.

**For minimal changes:**
- Generate one meaningful commit message covering the changes.

**For larger changes:**
- Break implementation into logically meaningful units.
- Generate multiple commits corresponding to those units.
- Ensure commits are ordered logically and represent coherent changes.

The user should be able to:

- Review generated commit messages.
- Edit commit messages before committing.
- Review the proposed commit breakdown.

### Stage 7: Push

After commit preparation and explicit user approval:

- Create the Git commits.
- Push the dedicated working branch to the remote repository.
- Report final execution status.
- Provide a summary of implemented changes, validation results, and commit information.

Pushing changes must always require explicit user approval.

---

## 3. Git Branch Isolation

**All Software Factory modifications must happen on a dedicated branch.**

The default branch must never be directly modified or pushed to by the factory.

Git workflow:

1. Clone the supplied repository.
2. Identify its default branch.
3. Inspect the repository's current Git state.
4. Create a dedicated working branch for the task.
5. Perform all implementation, modifications, and corrections on that branch.
6. Review and validate changes.
7. Prepare one or multiple commits with editable messages.
8. Obtain explicit user approval.
9. Push the working branch to the remote repository.

Additional requirements:

- Use descriptive branch names based on the task.
- Preserve existing uncommitted changes; never overwrite or discard them silently.
- Ensure all generated commits belong to the dedicated working branch.
- Keep each execution isolated from other project executions.
- Never push directly to the default branch.

Treat the working branch as an isolated execution boundary for every factory task.

---

## 4. Model Configuration and Provider Architecture

The underlying execution harness will be **Pi**, which will handle LLM execution through its existing AI abstraction.

We will primarily use open-weight models that may not be frontier-level models.

### 4.1 Model Configuration

The model configuration will be maintained centrally through the Software Factory's `.env` file.

Example:

```env
LLM_PROVIDER=software-factory
LLM_BASE_URL=https://your-inference-provider.com/v1
LLM_API_KEY=your-api-key
LLM_MODEL_ID=your-open-weight-model
```

These environment variables will be used to configure Pi's custom provider through `models.json`.

### 4.2 Custom Provider Through models.json

We will use Pi's custom provider configuration mechanism rather than implementing an independent LLM client.

Pi's `models.json` will define:

- Provider identifier.
- API base URL.
- API key through environment-variable interpolation.
- API compatibility mode, such as `openai-completions` or another supported OpenAI-compatible API.
- Model identifier.
- Model capabilities, including reasoning support, supported input types, context window, and maximum output tokens.

Illustrative configuration:

```json
{
  "providers": {
    "software-factory": {
      "baseUrl": "$LLM_BASE_URL",
      "apiKey": "$LLM_API_KEY",
      "api": "openai-completions",
      "models": [
        {
          "id": "$LLM_MODEL_ID",
          "name": "Software Factory Model",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 32768,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

The actual configuration must follow Pi's supported schema. Model capabilities and API compatibility must be verified against the selected inference provider.

### 4.3 Configuration Responsibilities

- `.env` is the source of truth for model credentials and provider configuration.
- `models.json` provides Pi with the custom provider and model definition.
- Pi handles model execution, streaming, tool calling, and its underlying AI abstraction.
- Software Factory orchestrates agents and workflows on top of Pi.

The factory should support switching between different OpenAI-compatible inference providers and open-weight models without redesigning its agent architecture.

We should avoid introducing a separate LLM execution layer unless a specific limitation in Pi requires it.

---

## 5. Model Constraints and Design Philosophy

We intend to primarily use open-weight language models that are not necessarily frontier-level models.

This constraint must influence the entire architecture.

We should not assume exceptional reasoning capabilities, large context windows, or the ability to independently handle complex tasks.

Instead, the factory should compensate for model limitations through engineering.

Key principles:

- Break complex problems into smaller, well-defined tasks.
- Assign specialized responsibilities to agents.
- Use deterministic workflows wherever possible.
- Enforce structured inputs and outputs.
- Manage context efficiently.
- Use tools, scripts, and deterministic logic for non-reasoning tasks.
- Introduce validation and feedback loops at appropriate stages.
- Minimize unnecessary LLM calls and token consumption.

**The goal is to make the engineering system intelligent enough that it does not depend on exceptionally intelligent models.**

## 6. Human Interaction Philosophy

The factory should follow an autonomy-first approach.

It should not unnecessarily interrupt users with multiple questions during requirement clarification or planning.

Instead:

- Analyze the given requirements.
- Make reasonable assumptions.
- Evaluate available approaches internally.
- Select the most appropriate solution.
- Proceed with implementation.

Human intervention should be requested when:

- Critical information is missing.
- Multiple approaches have significant trade-offs.
- A decision has substantial architectural or business implications.
- An action is irreversible or potentially destructive.
- User authorization is required.

When human input is necessary:

- Explain the situation clearly.
- Present multiple meaningful options.
- Explain relevant trade-offs.
- Provide a custom input option.

Git push must always require explicit user approval.

## 7. Underlying Execution Harness

The Software Factory will be built on top of the [Pi coding agent harness](https://github.com/earendil-works/pi).

Pi will serve as the underlying execution environment.

We should leverage its existing capabilities wherever appropriate instead of rebuilding functionality unnecessarily.

The architecture should clearly separate:

- Core execution capabilities provided by Pi.
- Software Factory-specific workflows and orchestration.
- Specialized agents and their responsibilities.
- Context and project state management.
- Git operations and repository management.
- Validation, review, and quality assurance.
- UI and human interaction.
- Model provider configuration through `models.json`.

## 8. Planning Objectives

Before implementation, establish a comprehensive technical and architectural plan addressing:

1. **System Architecture:** Overall factory architecture and component boundaries.
2. **Workflow Orchestration:** How each stage is executed and coordinated.
3. **Agent Architecture:** Required agents, responsibilities, and communication contracts.
4. **Model Strategy:** Optimizing workflows for smaller open-weight models.
5. **Pi Integration:** Understanding Pi's extension points, runtime, SDK, and custom provider configuration.
6. **Repository Intelligence:** Efficiently understanding large and unfamiliar codebases.
7. **Context Management:** Preserving relevant project knowledge across tasks and sessions.
8. **Implementation Strategy:** Task decomposition and incremental development.
9. **Quality Assurance:** Testing, review, correction, and validation mechanisms.
10. **Git Integration:** Branch management, commit decomposition, editable messages, and pushing.
11. **Human-in-the-Loop:** Identifying decisions requiring user intervention and authorization.
12. **State and Persistence:** Tracking projects, execution progress, decisions, and artifacts.
13. **Extensibility:** Supporting additional models, tools, and workflows.
14. **Security:** Credential management, repository access, execution isolation, and Git operation safeguards.
15. **Implementation Roadmap:** Building and validating the factory incrementally.

The final output should be a practical engineering blueprint with architecture diagrams, workflow definitions, component responsibilities, and an incremental implementation roadmap.

## 9. End Goal

Create an autonomous, model-efficient, and extensible Software Factory capable of working with both new and existing repositories.

A user should be able to provide a repository and a software requirement, let the factory understand and implement the necessary changes, review the results, approve the commits, and push the completed working branch.

**The factory should handle the engineering complexity. The user should focus on defining what needs to be built.**