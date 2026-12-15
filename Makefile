.PHONY: build build-all build-fast build-only build-rebuild rebuild check check-fast check-all test test-fast test-integration test-all lint clean watch install prepare-build source-build source-install worktree-sweep source-build-windows source-build-windows-arm64

.DEFAULT_GOAL := build

HOST_TARGET = $(shell node --input-type=module -e "import { hostReleaseTarget } from './packages/myco/scripts/release-targets.mjs'; process.stdout.write(hostReleaseTarget()?.name ?? 'unsupported-host')")
NODE_ENGINE = $(shell sed -n 's/.*"node":[[:space:]]*"\([^"]*\)".*/\1/p' packages/myco/package.json)
BUN_NOTICE_SHOWN_ON_ENTRY := $(MYCO_BUN_NOTICE_SHOWN)
export MYCO_BUN_NOTICE_SHOWN := 1

.PHONY: deps
deps:
	@command -v node >/dev/null 2>&1 || { echo 'Myco: Node.js $(NODE_ENGINE) with npm is required. Install from https://nodejs.org/.' >&2; exit 1; }
	@command -v bun >/dev/null 2>&1 || { echo 'Myco: bun is required. Install Bun: curl -fsSL https://bun.sh/install | bash' >&2; exit 1; }
	@MYCO_BUN_NOTICE_SHOWN="$(BUN_NOTICE_SHOWN_ON_ENTRY)" bun --no-env-file scripts/ensure-deps.ts $(if $(filter source-build-windows,$(MAKECMDGOALS)),--target=windows-x64)$(if $(filter source-build-windows-arm64,$(MAKECMDGOALS)),--target=windows-arm64)

build: check-fast
	$(MAKE) build-only
build-all: check-all
	$(MAKE) build-only
build-fast: build
build-only: deps
	npm run build
build-rebuild: rebuild build
rebuild: deps
	npm rebuild
check-fast: lint test-fast
check-all: lint test-all
check: check-all
lint: deps
	npm run lint
test: test-fast
test-fast: deps
	npm run test:fast
test-all: deps
	npm test
test-integration: deps
	npm run test:integration
watch: deps
	npm run build:watch
clean:
	rm -rf packages/myco/dist packages/myco-shared/dist
install: deps

# Native assets and generated carriers required by the compiled product.
prepare-build: deps
	bash packages/myco/scripts/build-libsqlite3-target.sh $(HOST_TARGET)
	npm run build:ui
	cd packages/myco && npm run codegen

source-build: prepare-build
	cd packages/myco && TARGET=$(HOST_TARGET) node scripts/build-single-target.mjs
	cd packages/myco && node scripts/verify-build.mjs

source-install: deps
	node --import tsx scripts/source-install.ts

.PHONY: source-deploy
source-deploy: export MYCO_SOURCE_DEPLOY_COMMIT = $(COMMIT)
source-deploy:
	@node --import tsx scripts/source-deploy.ts

worktree-sweep: deps
	@bun --no-env-file scripts/worktree-sweep.ts $(ARGS)


# Cross-compile the same member/server product for a Windows development machine.
source-build-windows: deps
	npm run build:ui
	cd packages/myco && npm run codegen
	npm i --no-save --force sqlite-vec-windows-x64
	bash packages/myco/scripts/build-libsqlite3-target.sh windows-x64
	cd packages/myco && BASELINE=1 TARGET=windows-x64 node scripts/build-single-target.mjs

# Cross-compile the member and runner product for a Windows ARM64 machine. It carries no native SQLite artifacts, so it
# hosts no Deployment and needs no compiler.
source-build-windows-arm64: deps
	npm run build:ui
	cd packages/myco && npm run codegen
	cd packages/myco && TARGET=windows-arm64 node scripts/build-single-target.mjs
