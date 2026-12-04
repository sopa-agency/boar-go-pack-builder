# BOAR Go Pack: build knowledge packs from the terminal. Guide: docs/GOPACK.md.
NODE ?= node

.PHONY: help setup start build test

help:
	@echo "make setup                 Node, npm install, adb, phone check, inputs"
	@echo "make start                 the Go Pack wizard (ARGS=--dry-run stops at the build screen)"
	@echo "make build CONFIG=f.json   the same build from a config, no questions"
	@echo "make test                  unit tests"

setup:
	@$(NODE) gopack/cli.mjs setup

start:
	@$(NODE) gopack/cli.mjs start $(ARGS)

build:
	@test -n "$(CONFIG)" || { echo "usage: make build CONFIG=pack.json"; exit 2; }
	@$(NODE) gopack/cli.mjs build "$(CONFIG)" $(ARGS)

test:
	@$(NODE) --test test/*.mjs
