export * from "./assignments.js";
import { createProgress } from "./progress.js";
import { createReplies } from "./replies.js";
import { createCoding } from "./coding.js";
import { createHandoffs } from "./handoff.js";
import { createConfiguration } from "./configuration.js";
import { createRuntime } from "./runtime.js";
import { createChats } from "./chat.js";
import { createArtifacts } from "./artifacts.js";
import type { LoadedAgent } from "./definition.js";

export * from "./definition.js";
export { loadWorkflow, loadAnyWorkflow, type WorkflowDefinition, type WorkflowStep, type SharedWorkflowDefinition, type LoadedWorkflow } from "./workflow-definition.js";
export { sharedWorkflowDoc } from "./shared-workflows.js";
export { prepareHostRepository, type HostCiConfig, type HostRepositoryConfig, type PreparedRepository } from "./workflow-repository.js";
export type { AgentAvatar } from "./avatars.js";
export type { AgentEnvironment, EnvironmentKind } from "./environments.js";
export { connectMcpServers } from "./mcp.js";
export type { McpServers } from "./mcp.js";
export { publicCommentary, publicAnswer } from "./commentary.js";
export { WorkspaceClient, WorkspaceEnvironment } from "./workspace.js";
export type { WorkspaceImage, WorkspaceRelease, WorkspaceRecord, WorkspaceTransport } from "./workspace.js";
export { privateStateDirectory } from "./private-state.js";
export { nextScheduleAt, prevScheduleAt } from "./schedules.js";
export type { AgentSchedule, PromptSchedule, ProgramSchedule } from "./schedules.js";
export { instanceMessagingExtension, savedSelfMessage } from "./messages.js";
export { createWorkflowProgress } from "./workflow-progress.js";
export type { WorkflowWatch, WorkflowObservation } from "./workflow-progress.js";
export type { InstanceMessage } from "./messages.js";
export { loadRepositoryInstructions } from "./instructions.js";
export { loadSkills } from "./skills.js";
export { definitionResourcesExtension } from "./definition-resources.js";
export type { Skill } from "./skills.js";
export { connectInTerminal } from "./service-terminal.js";
export type { ServiceTerminalOptions } from "./service-terminal.js";
export { UserCredentials, CredentialError } from "./credentials.js";
export type { CredentialProvider, CredentialStatus } from "./credentials.js";
export { credentialCommand, promptForSecret } from "./credential-cli.js";
export { withPrivateProviderErrors } from "./private-provider-errors.js";
export type { AgentHost, OpenOptions, RunnerState, StatusFile, StartOptions, StorageFactory } from "./runtime.js";
export type { AgentSetup } from "./configuration.js";
export type { Chat, ChatInitializer, ChatMessage, ChatService, ChatSnapshot, ChatVisibility, CreateChatOptions } from "./chat.js";
export type { ReplyDestination, ReplyDetails, ReplySink, StatusSink } from "./replies.js";
export { context, projectChatMessages } from "./chat.js";
export { batchProgress } from "./progress.js";
export { run } from "./run.js";
export { openParked, type ParkedHost, type ParkedOptions } from "./parked.js";
export { AgentClient, connectClient } from "./client.js";
export type { ClientConnection, ChatWatch } from "./client.js";
export type { ClientGrant, ClientUser, ScheduleSummary, WhoAmIResult } from "./protocol.js";
export { Users, type UserIdentity, type DelegateIdentity, type InboundIdentity, type UserRole, type EnrolledUser, type DelegateGrant } from "./users.js";
export { childToolPolicy, privateSender } from "./access.js";
export { chatIdentity } from "./chat-identity.js";
export { requirePrivateUser, requirePrivateAuthority, historicalMessageAuthor, historicalMessageAuthors } from "./private-review.js";
export { requireDelegatedTask } from "./delegation-workers.js";
export type { Adapter, PreparedAdapter, ParkedAdapter, IntakePosition, RunOptions } from "./run.js";
export { configuredReviewActions, type CompletedReview, type ReviewCompletedHandler, type ReviewPolicy } from "./review-actions.js";
export { ProcessScope, serveProcess, cancelService } from "./process-scope.js";
export { nativeToolProxies, openNativeTools } from "./native-tools.js";
export type { NativeToolCommand } from "./native-tools.js";
export { requireKnowledge } from "./knowledge-required.js";
export { onDemandMemory, compareMemory, memoryComparison, type MemoryReference, type MemoryComparison } from "./memory.js";
export { RequestCompletion, RequestWork, recordRequestCancellation, requestReply } from "./request-completion.js";
export type { RequestState } from "./request-completion.js";
export { WaitUntil, savedTimedReply } from "./wait-until.js";
export { ArtifactStore, artifactFilename, artifactMimeType } from "./artifacts.js";
export type { Artifact, ArtifactBackend, ArtifactRecord, ArtifactDelivery, ArtifactSource, ArtifactSink, ArtifactOptions } from "./artifacts.js";

/** Keep a namespace fixed for the lifetime of its persisted native sessions. */
export function createRunner(options: { namespace?: string; workspacePrefix?: string; progressNotes?: boolean; conversationalProgressMs?: number; progressInstructions?: (agent: LoadedAgent) => string } = {}) {
  const namespace = options.namespace ?? "dispatch";
  if (!/^[a-z][a-z0-9-]*$/.test(namespace)) throw new Error("Invalid durable namespace.");
  const progress = createProgress(namespace, options.progressNotes, options.conversationalProgressMs);
  const artifacts = createArtifacts(namespace);
  const replies = createReplies(namespace);
  const coding = createCoding(namespace, options.workspacePrefix);
  const handoffs = createHandoffs(namespace, progress.Progress, replies.publishReply);
  const configuration = createConfiguration(coding.codingExtension, handoffs.handoffExtension, progress, options.progressInstructions, namespace);
  const runtime = createRuntime(namespace, configuration.agentConfiguration, handoffs.Handoffs, coding.codingEnvironment, artifacts, progress.ProgressTools);
  const chats = createChats(namespace, runtime.openAgent, handoffs.Handoffs, artifacts.Artifacts);
  return { namespace, Progress: progress.Progress, ProgressTools: progress.ProgressTools, ...artifacts, ...replies, ...coding, ...handoffs, ...configuration, ...runtime, ...chats };
}

export type Runner = ReturnType<typeof createRunner>;

export { ThreadProcesses } from "./thread-processes.js";
export type { ThreadInput, ThreadExecution, ThreadExecutor, ThreadLaunch } from "./thread-processes.js";

export { prepareContent, ContentError } from "./chat-content.js";
export type { AttachmentFile } from "./chat-content.js";
export { projectChatTools } from "./chat-tools.js";
export type { ChatToolCall } from "./chat-tools.js";

export { projectChatTurns } from "./chat-turns.js";
export type { ChatTurn } from "./chat-turns.js";
export { sessionAgent } from "./session-agent.js";
export { piDurableVersion } from "./runtime-version.js";

export { unfinishedStores } from "./store-status.js";

export { recordModelUsage } from "./model-usage.js";
