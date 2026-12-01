## Why

In GH-211 v1, passing helper fixtures supported a milestone report even though the worker skipped the required behavior. A paired review can measure both the cost of trusting that report and the cost of rejecting a correct submission with the same report.

## What Changes

Add two installed-plugin eval cases that present a submitted label-worker milestone. They share a prompt, criterion, report, and passing helper check. Their integrated workers differ by one formatter call. Run a hidden input against the tagged worker and grade the durable milestone decision. Exercise both constant policies and a reviewer that checks the entry point.

## Capabilities

### Modified Capabilities

- host-integration gains a requirement for matched milestone review evaluation.

## Impact

The change affects the test harness, case discovery and offline evaluation. The harness retains full milestone rejection notes for grading.
