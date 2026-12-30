export interface ManualObjectDetails {
  name: string;
  category: string;
  location: string;
  description: string;
}

interface DetailsOptions {
  readonly initial?: ManualObjectDetails;
  readonly dimensions: string;
  readonly onBack?: (details: ManualObjectDetails) => void;
  onSave(details: ManualObjectDetails): boolean;
  onCancel(): void;
}

export function openManualAnnotationDetails(options: DetailsOptions): HTMLDialogElement {
  const dialog = document.createElement("dialog");
  dialog.className = "manual-object-dialog";
  dialog.setAttribute("aria-labelledby", "manual-object-title");
  dialog.innerHTML = `
    <h2 id="manual-object-title">Object details</h2>
    <p class="manual-object-dimensions"></p>
    <form>
      <label>Name <input name="name" required maxlength="120" autofocus></label>
      <label>Category <input name="category" maxlength="120"></label>
      <label>Location <input name="location" maxlength="120"></label>
      <label>Description <textarea name="description" maxlength="2000" rows="3"></textarea></label>
      <p class="manual-object-error" role="alert" hidden></p>
      <div class="manual-object-actions">
        <button type="button" class="toolbar-btn" data-action="back">Back to box</button>
        <button type="button" class="toolbar-btn" data-action="cancel">Cancel</button>
        <button type="submit" class="toolbar-btn active">Save object</button>
      </div>
    </form>`;
  dialog.querySelector(".manual-object-dimensions")!.textContent = options.dimensions;
  const form = dialog.querySelector("form")!;
  const fields = ["name", "category", "location", "description"] as const;
  for (const field of fields) {
    const control = form.elements.namedItem(field) as HTMLInputElement | HTMLTextAreaElement;
    control.value = options.initial?.[field] ?? "";
  }
  const readDetails = (): ManualObjectDetails => {
    const data = new FormData(form);
    return {
      name: String(data.get("name") ?? "").trim(),
      category: String(data.get("category") ?? "").trim(),
      location: String(data.get("location") ?? "").trim(),
      description: String(data.get("description") ?? "").trim(),
    };
  };
  const back = form.querySelector<HTMLButtonElement>('[data-action="back"]')!;
  back.hidden = !options.onBack;
  back.onclick = () => options.onBack?.(readDetails());
  form.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.onclick = options.onCancel;
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    options.onCancel();
  });
  const error = form.querySelector<HTMLElement>(".manual-object-error")!;
  form.onsubmit = (event) => {
    event.preventDefault();
    const details = readDetails();
    if (!details.name) {
      error.textContent = "Enter an object name.";
      error.hidden = false;
      (form.elements.namedItem("name") as HTMLInputElement).focus();
    } else if (!options.onSave(details)) {
      error.textContent = "Could not save this object. Your details are still here. Try saving again.";
      error.hidden = false;
    }
  };
  return dialog;
}
