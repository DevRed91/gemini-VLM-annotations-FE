import { searchObjects } from "../spatial/ObjectMatcher.ts";
import type { SearchableObject, SearchQuery, SearchResult } from "../spatial/types.ts";
import { parseLocalQuery } from "./LocalQueryParser.ts";

export interface ChatResultItem {
  readonly annotationId: string;
  readonly label: string;
  readonly status: "matched" | "ambiguous";
}

export interface ChatMessage {
  readonly id: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly results?: readonly ChatResultItem[];
  readonly quantifier?: SearchQuery["quantifier"];
}

export type ChatSceneStatus = "loading" | "ready" | "unavailable";

export interface ChatSelectionAdapter {
  setChatSelection(annotationIds: readonly string[]): void;
  clearChatSelection(): void;
}

export interface ChatViewState {
  readonly messages: readonly ChatMessage[];
  readonly loading: boolean;
  readonly sceneStatus: ChatSceneStatus;
}

export type InventoryProvider = () => readonly SearchableObject[] | null;
export type ChatSearch = (inventory: readonly SearchableObject[], query: SearchQuery) => SearchResult;

const ANNOTATION_SCOPE = "Search covers annotations in the current scene only; unannotated objects aren't included.";
const SEARCH_FAILURE = "Search couldn't be completed. Please try a simpler object name.";

/** Orchestrates parsing, deterministic matching, and user-facing chat messages. */
export class ChatController {
  private messages: ChatMessage[] = [];
  private readonly queries = new Map<number, SearchQuery>();
  private resultSelection: { messageId: number; annotationIds: readonly string[] } | undefined;
  private loading = false;
  private sceneStatus: ChatSceneStatus = "loading";
  private sceneVersion = 0;
  private messageSequence = 0;
  private readonly getInventory: InventoryProvider;
  private readonly onChange: (state: ChatViewState) => void;
  private readonly search: ChatSearch;
  private readonly yieldToRender: () => Promise<void>;
  private readonly selectionAdapter: ChatSelectionAdapter | undefined;

  constructor(
    getInventory: InventoryProvider,
    onChange: (state: ChatViewState) => void,
    search: ChatSearch = searchObjects,
    yieldToRender: () => Promise<void> = () => Promise.resolve(),
    selectionAdapter?: ChatSelectionAdapter,
  ) {
    this.selectionAdapter = selectionAdapter;
    this.getInventory = getInventory;
    this.onChange = onChange;
    this.search = search;
    this.yieldToRender = yieldToRender;
    this.pushMessage("assistant", `Ask about an annotated object. ${ANNOTATION_SCOPE}`);
    this.emit();
  }

  getState(): ChatViewState {
    return { messages: [...this.messages], loading: this.loading, sceneStatus: this.sceneStatus };
  }

  async submitQuery(message: string): Promise<void> {
    if (this.loading) return;
    this.pushMessage("user", message.trim());
    // A submitted search starts from an explicitly unselected state. This
    // prevents a previous search's emphasis from surviving into a new query.
    this.clearSelection();
    if (!message.trim()) {
      this.pushMessage("assistant", "Enter an object to search for, such as “chair”.");
      this.emit();
      return;
    }

    if (this.sceneStatus !== "ready") {
      this.pushMessage("assistant", this.sceneStatus === "loading"
        ? "The scene is still loading. Try again when it is ready."
        : "The current scene is unavailable, so its annotations can't be searched.");
      this.emit();
      return;
    }

    const parsed = parseLocalQuery(message);
    if (!parsed.ok) {
      this.pushMessage("assistant", parsed.reason);
      this.emit();
      return;
    }

    const version = this.sceneVersion;
    this.loading = true;
    this.emit();
    try {
      await this.yieldToRender();
      if (version !== this.sceneVersion) return;
      const inventory = this.getInventory();
      if (!inventory) {
        this.pushMessage("assistant", "The current scene is unavailable, so its annotations can't be searched.");
        return;
      }
      const id = ++this.messageSequence;
      const response = this.searchResponse(id, this.search(inventory, parsed.query), inventory, parsed.query);
      this.queries.set(id, parsed.query);
      this.messages.push(response);
    } catch (error) {
      console.error("Spatial Search failed:", error);
      this.pushMessage("assistant", SEARCH_FAILURE);
    } finally {
      if (version === this.sceneVersion) {
        this.loading = false;
        this.emit();
      }
    }
  }

  clearConversation(): void {
    this.clearSelection();
    this.messages = [];
    this.queries.clear();
    this.pushMessage("assistant", `Conversation cleared. ${ANNOTATION_SCOPE}`);
    this.emit();
  }

  setSceneStatus(status: ChatSceneStatus): void {
    this.clearSelection();
    this.sceneVersion++;
    this.sceneStatus = status;
    this.loading = false;
    this.queries.clear();
    if (status === "loading") {
      this.messages = [];
      this.pushMessage("assistant", "Loading the current scene's annotations…");
    } else if (status === "ready") {
      this.messages = [];
      this.pushMessage("assistant", `Scene ready. ${ANNOTATION_SCOPE}`);
    } else {
      this.messages = [];
      this.pushMessage("assistant", "Scene unavailable. Load a scene with annotations to search.");
    }
    this.emit();
  }

  selectAnnotation(annotationId: string, messageId?: number): void {
    this.selectAnnotations([annotationId], messageId);
  }

  selectAnnotations(annotationIds: readonly string[], messageId?: number): void {
    if (this.sceneStatus !== "ready") return;
    const inventory = this.getInventory();
    if (!inventory) {
      this.clearSelection();
      return;
    }
    const validIds = new Set(inventory.map((object) => object.objectId));
    const resultIds = messageId === undefined ? undefined : this.resultIds(messageId);
    const requested = Array.isArray(annotationIds)
      ? annotationIds.filter((id) => validIds.has(id) && (!resultIds || resultIds.has(id)))
      : [];
    this.resultSelection = messageId === undefined ? undefined : { messageId, annotationIds: requested };
    this.selectionAdapter?.setChatSelection(requested);
  }

  clearSelection(): void {
    this.resultSelection = undefined;
    this.selectionAdapter?.clearChatSelection();
  }

  /** Refresh historical results against the current annotations and spatial relations. */
  inventoryChanged(): void {
    if (this.queries.size === 0) return;
    const inventory = this.getInventory();
    if (!inventory) return;
    let changed = false;
    this.messages = this.messages.map((message) => {
      const query = this.queries.get(message.id);
      if (!query) return message;
      let next: ChatMessage;
      try {
        next = this.searchResponse(message.id, this.search(inventory, query), inventory, query);
      } catch (error) {
        console.error("Spatial Search refresh failed:", error);
        next = { id: message.id, role: "assistant", text: SEARCH_FAILURE };
      }
      const updatedText = `${next.text} Results updated after an annotation change.`;
      const before = message.results ?? [];
      const after = next.results ?? [];
      if ((message.text === next.text || message.text === updatedText) &&
        before.length === after.length && before.every((item, index) =>
        item.annotationId === after[index].annotationId && item.label === after[index].label &&
        item.status === after[index].status)) {
        return message;
      }
      changed = true;
      return { ...next, text: updatedText };
    });
    if (!changed) return;
    if (this.resultSelection) {
      const { messageId, annotationIds } = this.resultSelection;
      const valid = this.resultIds(messageId);
      if (annotationIds.some((id) => !valid.has(id))) this.selectAnnotations(annotationIds, messageId);
    }
    this.emit();
  }

  private resultIds(messageId: number): ReadonlySet<string> {
    return new Set(this.messages.find((message) => message.id === messageId)?.results?.map((item) => item.annotationId));
  }

  private searchResponse(
    id: number,
    result: SearchResult,
    inventory: readonly SearchableObject[],
    query: SearchQuery,
  ): ChatMessage {
    if (result.status === "no-match") {
      return { id, role: "assistant", text: "No matching annotated objects found." };
    }
    const byId = new Map(inventory.map((object) => [object.objectId, object.semanticLabel]));
    const matchStatus = result.status;
    const results = result.annotationIds.flatMap((annotationId) => {
      const label = byId.get(annotationId);
      return label === undefined ? [] : [{
        annotationId,
        label,
        status: matchStatus,
      }];
    });
    const text = result.status === "ambiguous"
      ? `I found ${result.matchCount} matching objects. Please narrow your search.`
      : `Found ${result.matchCount} matching annotation${result.matchCount === 1 ? "" : "s"}.`;
    return { id, role: "assistant", text, results, quantifier: query.quantifier ?? "all" };
  }

  private pushMessage(role: ChatMessage["role"], text: string): void {
    this.messages.push({ id: ++this.messageSequence, role, text });
  }

  private emit(): void {
    this.onChange(this.getState());
  }
}
