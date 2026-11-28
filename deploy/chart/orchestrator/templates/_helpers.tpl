{{/* The daemon's name, and the prefix of every resource. */}}
{{- define "orchestrator.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default "orchestrator" .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "orchestrator.workerName" -}}{{ include "orchestrator.fullname" . }}-worker{{- end -}}
{{- define "orchestrator.verifierName" -}}{{ include "orchestrator.fullname" . }}-verifier{{- end -}}
{{- define "orchestrator.configName" -}}{{ include "orchestrator.fullname" . }}-config{{- end -}}

{{/* The daemon's Service URL, advertised to agents (apiBaseUrl) and used by the loops (ORCH_API). */}}
{{- define "orchestrator.apiUrl" -}}
http://{{ include "orchestrator.fullname" . }}.{{ .Release.Namespace }}.svc:{{ .Values.service.port }}
{{- end -}}

{{- define "orchestrator.postgresName" -}}
{{- default (printf "%s-postgres" (include "orchestrator.fullname" .)) .Values.postgres.cnpg.name -}}
{{- end -}}

{{/* The Secret holding the store URI: the CloudNativePG application Secret, or postgres.existingSecret. */}}
{{- define "orchestrator.postgresSecret" -}}
{{- if .Values.postgres.cnpg.create -}}
{{- printf "%s-app" (include "orchestrator.postgresName" .) -}}
{{- else -}}
{{- required "postgres.existingSecret: name the Secret whose key (postgres.key) holds the connection URI, or set postgres.cnpg.create" .Values.postgres.existingSecret -}}
{{- end -}}
{{- end -}}

{{- define "orchestrator.postgresKey" -}}
{{- if .Values.postgres.cnpg.create -}}uri{{- else -}}{{ .Values.postgres.key }}{{- end -}}
{{- end -}}

{{- define "orchestrator.authSecret" -}}
{{- required "auth.existingSecret: name the Secret holding the API tokens (keys auth.operatorKey and auth.workerKey), or set auth.enabled=false for a one-user preview" .Values.auth.existingSecret -}}
{{- end -}}

{{/* The chart's labels; component is the pod's app.kubernetes.io/name, as in deploy/base. */}}
{{- define "orchestrator.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: orchestrator
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}

{{/* Selector labels of one component: orchestrator, orchestrator-worker or orchestrator-verifier, in this release. */}}
{{- define "orchestrator.selector" -}}
app.kubernetes.io/name: {{ .component }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{- define "orchestrator.image" -}}
{{- $img := .img | default dict -}}
{{- $repo := default .root.Values.image.repository $img.repository -}}
{{- $tag := default (default .root.Chart.AppVersion .root.Values.image.tag) $img.tag -}}
{{- printf "%s:%s" $repo $tag -}}
{{- end -}}

{{- define "orchestrator.pullPolicy" -}}
{{- $img := .img | default dict -}}
{{- default .root.Values.image.pullPolicy $img.pullPolicy -}}
{{- end -}}

{{/* GIT_SSH_COMMAND naming the mounted key and known_hosts, checked strictly. */}}
{{- define "orchestrator.gitSshCommand" -}}
ssh -i {{ .Values.git.ssh.mountPath }}/ssh-privatekey -o IdentitiesOnly=yes -o UserKnownHostsFile={{ .Values.git.ssh.mountPath }}/known_hosts -o StrictHostKeyChecking=yes
{{- end -}}

{{/* The worker token, read from the auth Secret; for the workers, the verifiers and the daemon. */}}
{{- define "orchestrator.workerTokenEnv" -}}
{{- if .Values.auth.enabled }}
- name: ORCH_WORKER_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "orchestrator.authSecret" . }}
      key: {{ .Values.auth.workerKey }}
{{- end }}
{{- end -}}

{{/* The loops' git settings: the git allowlist and the mounted key. */}}
{{- define "orchestrator.loopGitEnv" -}}
{{- with .Values.git.env }}
- name: ORCH_GIT_ENV
  value: {{ join "," . | quote }}
{{- end }}
{{- if .Values.git.ssh.enabled }}
- name: ORCH_GIT_SSH_KEY_FILE
  value: {{ .Values.git.ssh.mountPath }}/ssh-privatekey
- name: ORCH_GIT_KNOWN_HOSTS_FILE
  value: {{ .Values.git.ssh.mountPath }}/known_hosts
{{- end }}
{{- end -}}

{{/* orchestrator.yaml: the keys the chart derives from its values, with .Values.config merged over them. */}}
{{- define "orchestrator.config" -}}
{{- $userGit := .Values.config.git | default dict -}}
{{- $userStore := .Values.config.store | default dict -}}
{{- if hasKey $userGit "originUrl" -}}
{{- fail "config.git.originUrl: set origin.url instead; it is both REPO_URL and git.originUrl, so the two cannot differ" -}}
{{- end -}}
{{- if hasKey $userGit "workerOriginUrl" -}}
{{- fail "config.git.workerOriginUrl: set origin.workerUrl instead" -}}
{{- end -}}
{{- range $k := list "url" "urlFile" "kind" -}}
{{- if hasKey $userStore $k -}}
{{- fail (printf "config.store.%s: the chart owns it; the store URL comes only from the mounted Secret (postgres.cnpg or postgres.existingSecret), never from the ConfigMap" $k) -}}
{{- end -}}
{{- end -}}
{{- $runner := dict "mode" "pull" "access" .Values.runner.access -}}
{{- with .Values.runner.env }}{{- $_ := set $runner "env" . -}}{{- end -}}
{{- $verifier := dict "mode" .Values.verifierMode -}}
{{- with .Values.verifier.env }}{{- $_ := set $verifier "env" . -}}{{- end -}}
{{- $store := dict "kind" "postgres" "urlFile" "/var/run/secrets/orchestrator/postgres/uri" "flushDeadlineMs" (int .Values.postgres.flushDeadlineMs) -}}
{{- with .Values.postgres.schema }}{{- $_ := set $store "schema" . -}}{{- end -}}
{{- with .Values.postgres.runId }}{{- $_ := set $store "runId" . -}}{{- end -}}
{{- $git := dict "pushIntegration" true "originUrl" (required "origin.url: the repository's URL (git@github.com:owner/repo.git, https://..., git://...)" .Values.origin.url) -}}
{{- with .Values.origin.workerUrl }}{{- $_ := set $git "workerOriginUrl" . -}}{{- end -}}
{{- with .Values.git.env }}{{- $_ := set $git "env" . -}}{{- end -}}
{{- $cfg := dict "runner" $runner "verifier" $verifier "daemon" (dict "idleExitMs" 0) "apiBind" "0.0.0.0" "apiPort" (int .Values.service.port) "apiBaseUrl" (include "orchestrator.apiUrl" .) "store" $store "git" $git -}}
{{- with .Values.integrationBranch }}{{- $_ := set $cfg "integrationBranch" . -}}{{- end -}}
{{- toYaml (mustMergeOverwrite $cfg (deepCopy .Values.config)) -}}
{{- end -}}
