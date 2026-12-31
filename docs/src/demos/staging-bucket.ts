import type { CorpusCliConfig } from "../../../cli/config-schema.js";

const env = "staging";
const env_vars = { CORPUS_R2_BUCKET: "my-bucket" };
const config = {
	default_env: "remote",
	environments: { [env]: { bucket: "staging-r2-bucket" } },
} satisfies CorpusCliConfig;

/** `corpus stores --env staging` with no wrangler bucket, and the two `SettingTrace` layers it shows. */
export const staging_bucket = {
	command: `corpus stores --env ${env}`,
	selector: { env },
	config,
	env_vars,
	wrangler: null,
	layers: [
		{ kind: "set", scope: "Env", name: "Shell", setBy: "CORPUS_R2_BUCKET", value: env_vars.CORPUS_R2_BUCKET },
		{
			kind: "set",
			scope: "Config",
			name: "corpus.config.ts",
			setBy: `${env}.bucket`,
			value: config.environments[env].bucket,
		},
	],
} as const;
