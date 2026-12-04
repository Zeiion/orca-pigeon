.PHONY: install test package
CARGO_TARGET_DIR ?= $(CURDIR)/.orca/build
export CARGO_TARGET_DIR
PACKAGE_DIR ?= $(CURDIR)/.orca/release/Pigeon

install:
	cargo install --locked --path . --root "$(HOME)/.local" --force

test:
	cargo build --locked
	PIGEON_BIN="$(CARGO_TARGET_DIR)/debug/pigeon" python3 tests/inbox.py
	PIGEON_BIN="$(CARGO_TARGET_DIR)/debug/pigeon" python3 tests/a2a.py
	PIGEON_BIN="$(CARGO_TARGET_DIR)/debug/pigeon" python3 tests/friends.py
	node --test tests/receiver.mjs tests/unread-preview.mjs

package:
	python3 scripts/package.py "$(PACKAGE_DIR)" \
		orca-plugin.json README.md README.zh-CN.md LICENSE assets/pigeon.svg assets/pigeon.png \
		assets/cover.jpg assets/screenshots/friend-chat.png assets/screenshots/inbox.png assets/screenshots/routing.png \
		src/worker.mjs src/network.mjs src/peers.mjs src/panel.jsx src/friend-topics.jsx src/chat-message.jsx src/conversation-settings.jsx src/routing.jsx src/fields.jsx src/i18n.js src/receiver.mjs src/unread-preview.mjs src/unread-popover.js
