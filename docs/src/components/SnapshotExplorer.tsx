import { Badge, Button, DiffView, JsonTree, Select, Timeline, type JsonValue } from "@f0rbit/ui";
import { For, Show, createSignal, createUniqueId } from "solid-js";
import type { PromotionSnapshot } from "../demos/promotion";
import "./SnapshotExplorer.css";

// UI-1.5.0:
// - DiffView: add `lineNumbers={false}`.
// - JsonTree: add `wrap`, and delete the marked rules in SnapshotExplorer.css.

type Data = {
	/** `build_promotion()`'s snapshots: v0 to v3. */
	snapshots: PromotionSnapshot[];
	/** The production lineage, newest first. v0 is not in it. */
	lineage: string[];
};

export type SnapshotExplorerProps = Data &
	({ variant?: "full"; href?: never } | { variant: "hero"; /** The Version sets page. */ href: string });

const PAIRS = [
	{ text: "Staging → production", from: "v2", to: "v3" },
	{ text: "Compare builds", from: "v0", to: "v1" },
];

const INDEPENDENT = "v0";

const shorten = (hash: string) => `${hash.slice(0, 8)}…`;

const parentOf = (snapshot: PromotionSnapshot) => snapshot.meta.parents.find((p) => p.role === "promoted_from");

const origin = (snapshot: PromotionSnapshot) => {
	const parent = parentOf(snapshot);
	return parent ? `promoted_from ${parent.version}` : "put";
};

const abbreviated = ({ meta }: PromotionSnapshot) =>
	({
		...meta,
		content_hash: shorten(meta.content_hash),
		data_key: meta.data_key.replace(meta.content_hash, shorten(meta.content_hash)),
	}) as JsonValue;

const verdict = (from: PromotionSnapshot, to: PromotionSnapshot) => {
	if (from.meta.content_hash !== to.meta.content_hash) return "Worker bundle changed";
	if (from === to) return "Same snapshot";
	return parentOf(to)?.version === from.meta.version ? "New snapshot · same content" : "Same content";
};

export default function SnapshotExplorer(props: SnapshotExplorerProps) {
	const [from, set_from] = createSignal("v2");
	const [to, set_to] = createSignal("v3");
	const title_id = createUniqueId();
	const hero = () => props.variant === "hero";

	const at = (version: string) => props.snapshots.find((s) => s.meta.version === version) ?? props.snapshots[0];
	const name = (version: string) => `${at(version).label} · ${version}`;
	const same = () => at(from()).meta.content_hash === at(to()).meta.content_hash;
	const artifact = (version: string) => at(version).manifest.builds.worker.artifact_ref;

	const items = () =>
		props.lineage.map((version) => ({
			id: version,
			title: name(version),
			timestamp: `${origin(at(version))} · ${shorten(at(version).meta.content_hash)}`,
			tone: version === to() ? ("success" as const) : ("default" as const),
			// Visually hidden by the stylesheet: the tone is otherwise the only cue.
			description: version === to() ? "Selected as To" : undefined,
		}));

	const choose = (label: string, value: () => string, set: (version: string) => void) => (
		<label>
			{label}
			<Select value={value()} onChange={(e) => set(e.currentTarget.value)}>
				<For each={props.snapshots}>
					{(s) => <option value={s.meta.version}>{`${s.meta.version} · ${s.label}`}</option>}
				</For>
			</Select>
		</label>
	);

	return (
		<section class={["cx-snap", "not-content", { "cx-snap-hero": hero() }]} aria-labelledby={title_id}>
			<div class="cx-snap-head">
				<div class="cx-snap-heading">
					{hero() ? (
						<h2 id={title_id} class="cx-snap-title">
							{props.snapshots[0].manifest.package}
						</h2>
					) : (
						<h3 id={title_id} class="cx-snap-title">
							{props.snapshots[0].manifest.package}
						</h3>
					)}
					<small>Snapshot lineage</small>
				</div>
				<Show when={props.href}>
					<a href={props.href}>Version sets →</a>
				</Show>
			</div>

			<div class="cx-snap-controls">
				<Show when={!hero()}>
					<div class="cx-snap-selects">
						{choose("From", from, set_from)}
						{choose("To", to, set_to)}
					</div>
				</Show>
				<div class="cx-snap-pairs">
					<For each={PAIRS}>
						{(pair) => (
							<Button
								variant="secondary"
								size="sm"
								pressed={from() === pair.from && to() === pair.to}
								onClick={() => {
									set_from(pair.from);
									set_to(pair.to);
								}}
							>
								{pair.text}
							</Button>
						)}
					</For>
				</div>
			</div>

			<div class="cx-snap-body">
				<div class="cx-snap-history">
					<Timeline items={items()} aria-label="Production lineage" />
					<Show when={!hero() || from() === INDEPENDENT || to() === INDEPENDENT}>
						<p class={["cx-snap-independent", { "cx-snap-chosen": to() === INDEPENDENT }]}>
							{`v0 · Independent put · ${shorten(at(INDEPENDENT).meta.content_hash)}`}
							<Show when={to() === INDEPENDENT}>
								<span class="sr-only">, selected as To</span>
							</Show>
						</p>
					</Show>
				</div>

				<div class="cx-snap-delta">
					<p class="cx-snap-summary" aria-live="polite" aria-atomic="true">
						<Badge size="sm">{name(from())}</Badge>
						<span>→</span>
						<Badge size="sm" variant="info">
							{name(to())}
						</Badge>
						<span class="sr-only">{`. ${verdict(at(from()), at(to()))}`}</span>
					</p>
					<Show
						when={same()}
						fallback={
							<DiffView
								label="Changed worker reference"
								fileName="builds.worker.artifact_ref"
								before={artifact(from())}
								after={artifact(to())}
								copy={false}
							/>
						}
					>
						<div class="cx-snap-same">
							<strong>{verdict(at(from()), at(to()))}</strong>
							<span>
								{from() === to() ? "Choose another version to compare." : "Identical content hash · no new blob."}
							</span>
						</div>
					</Show>
					<Show when={!hero()}>
						<div>
							{/* JsonTree seeds its expansion once, so each snapshot gets a fresh tree. */}
							<For each={[at(to())]}>
								{(snapshot) => (
									<JsonTree
										value={abbreviated(snapshot)}
										label={`Snapshot ${snapshot.meta.version}`}
										rootName={`Snapshot · ${snapshot.meta.version}`}
										defaultExpandDepth={3}
										copy={false}
									/>
								)}
							</For>
						</div>
					</Show>
					<small>Versions and hashes abbreviated.</small>
				</div>
			</div>
		</section>
	);
}
