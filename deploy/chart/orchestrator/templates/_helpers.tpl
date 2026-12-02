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
{{- $runner := dict "access" .Values.runner.access -}}
{{- if eq .Values.runner.access "remote" -}}
{{- $_ := set $runner "destination" "remote-pool" -}}
{{- else -}}
{{- $_ := set $runner "mode" "pull" -}}
{{- end -}}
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

{{/* PromQL label matchers selecting this installation's series: autoscaling.prometheus.selector, else the namespace and
Service target labels a ServiceMonitor scrape attaches. */}}
{{- define "orchestrator.promSelector" -}}
{{- default (printf "namespace=%q,service=%q" .Release.Namespace (include "orchestrator.fullname" .)) .Values.autoscaling.prometheus.selector -}}
{{- end -}}

{{/* Fail unless .value is a whole number of at least .min. Helm reads numbers from a values file as float64 and from
--set as int64; a string, a fraction or a missing value is refused. */}}
{{- define "orchestrator.requireInt" -}}
{{- $v := .value -}}
{{- if not (or (kindIs "int" $v) (kindIs "int64" $v) (kindIs "float64" $v)) -}}
{{- fail (printf "%s: must be a whole number, got %v (%s)" .name $v (kindOf $v)) -}}
{{- end -}}
{{- if ne (float64 $v) (float64 (int64 $v)) -}}
{{- fail (printf "%s: must be a whole number, got %v" .name $v) -}}
{{- end -}}
{{- if lt (int64 $v) (int64 .min) -}}
{{- fail (printf "%s: must be at least %d, got %d" .name (int64 .min) (int64 $v)) -}}
{{- end -}}
{{- end -}}

{{/* Fail unless .value is a number greater than zero (with .zeroOk, at least zero). A decimal string counts (--set
reads 0.5 as one), since KEDA takes thresholds as strings. */}}
{{- define "orchestrator.requireNumber" -}}
{{- $v := .value -}}
{{- if not (or (kindIs "int" $v) (kindIs "int64" $v) (kindIs "float64" $v) (and (kindIs "string" $v) (regexMatch "^-?[0-9]+(\\.[0-9]+)?$" $v))) -}}
{{- fail (printf "%s: must be a number, got %v (%s)" .name $v (kindOf $v)) -}}
{{- end -}}
{{- if or (lt (float64 $v) 0.0) (and (not .zeroOk) (eq (float64 $v) 0.0)) -}}
{{- fail (printf "%s: must be %s 0, got %v" .name (ternary "at least" "greater than" (default false .zeroOk)) $v) -}}
{{- end -}}
{{- end -}}

{{/* One KEDA ScaledObject: .name (the Deployment and the object), .pool (the values path, for messages), .cfg, .query. */}}
{{- define "orchestrator.scaledObject" -}}
{{- $root := .root -}}
{{- $cfg := .cfg -}}
{{- $p := .pool -}}
{{- include "orchestrator.requireInt" (dict "name" (printf "%s.minReplicas" $p) "value" $cfg.minReplicas "min" 0) -}}
{{- include "orchestrator.requireInt" (dict "name" (printf "%s.maxReplicas" $p) "value" $cfg.maxReplicas "min" 1) -}}
{{- if gt (int64 $cfg.minReplicas) (int64 $cfg.maxReplicas) -}}
{{- fail (printf "%s: minReplicas (%d) is greater than maxReplicas (%d)" $p (int64 $cfg.minReplicas) (int64 $cfg.maxReplicas)) -}}
{{- end -}}
{{- include "orchestrator.requireNumber" (dict "name" (printf "%s.threshold" $p) "value" $cfg.threshold) -}}
{{- include "orchestrator.requireNumber" (dict "name" (printf "%s.activationThreshold" $p) "value" $cfg.activationThreshold "zeroOk" true) -}}
{{- include "orchestrator.requireInt" (dict "name" (printf "%s.pollingInterval" $p) "value" $cfg.pollingInterval "min" 1) -}}
{{- include "orchestrator.requireInt" (dict "name" (printf "%s.cooldownPeriod" $p) "value" $cfg.cooldownPeriod "min" 0) -}}
{{- include "orchestrator.requireInt" (dict "name" (printf "%s.scaleDownStabilizationSeconds" $p) "value" $cfg.scaleDownStabilizationSeconds "min" 0) -}}
{{- $prom := $root.Values.autoscaling.prometheus -}}
---
# Scales the Deployment {{ .name }} from the daemon's demand gauges (docs/autoscaling.md). An empty query result (the
# daemon or its scrape gone) is an error, not zero: the HPA keeps its replicas, or KEDA applies the fallback.
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: {{ .name }}
  labels:
    {{- include "orchestrator.labels" $root | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ .name }}
  minReplicaCount: {{ int64 $cfg.minReplicas }}
  maxReplicaCount: {{ int64 $cfg.maxReplicas }}
  pollingInterval: {{ int64 $cfg.pollingInterval }}
  cooldownPeriod: {{ int64 $cfg.cooldownPeriod }}
  {{- with $cfg.fallback }}
  fallback:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  advanced:
    horizontalPodAutoscalerConfig:
      behavior:
        scaleDown:
          stabilizationWindowSeconds: {{ int64 $cfg.scaleDownStabilizationSeconds }}
  triggers:
    - type: prometheus
      metricType: AverageValue
      metadata:
        serverAddress: {{ $prom.serverAddress | quote }}
        query: {{ .query | quote }}
        threshold: {{ $cfg.threshold | toString | quote }}
        activationThreshold: {{ $cfg.activationThreshold | toString | quote }}
        ignoreNullValues: "false"
        unsafeSsl: {{ $prom.unsafeSsl | toString | quote }}
        {{- with $prom.namespace }}
        namespace: {{ . | quote }}
        {{- end }}
        {{- with $prom.authModes }}
        authModes: {{ . | quote }}
        {{- end }}
      {{- with $prom.authenticationRef.name }}
      authenticationRef:
        name: {{ . }}
        kind: {{ $prom.authenticationRef.kind | default "TriggerAuthentication" }}
      {{- end }}
{{- end -}}
