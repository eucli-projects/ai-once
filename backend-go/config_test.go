package main

import (
	"errors"
	"flag"
	"path/filepath"
	"strings"
	"testing"
)

func envLookupFromMap(values map[string]string) func(string) (string, bool) {
	return func(key string) (string, bool) {
		val, ok := values[key]
		return val, ok
	}
}

func TestParseRuntimeConfigPrecedenceCLIOverEnvOverDefault(t *testing.T) {
	envDir := filepath.Join(t.TempDir(), "from-env")
	cliDir := filepath.Join(t.TempDir(), "from-cli")

	env := envLookupFromMap(map[string]string{
		envDataDir:      envDir,
		envSessionToken: "env-token",
		envPort:         "21001",
	})

	cfgEnv, err := parseRuntimeConfig(nil, env)
	if err != nil {
		t.Fatalf("env-only config failed: %v", err)
	}
	if cfgEnv.DataDir != envDir || cfgEnv.Token != "env-token" || cfgEnv.Port != 21001 {
		t.Fatalf("unexpected env config: %+v", cfgEnv)
	}

	cfgCLI, err := parseRuntimeConfig([]string{
		"-data-dir", cliDir,
		"-token", "cli-token",
		"-port", "21002",
	}, env)
	if err != nil {
		t.Fatalf("cli override config failed: %v", err)
	}
	if cfgCLI.DataDir != cliDir || cfgCLI.Token != "cli-token" || cfgCLI.Port != 21002 {
		t.Fatalf("unexpected cli override config: %+v", cfgCLI)
	}
}

func TestParseRuntimeConfigDefaultsPortToZeroAndRejectsInvalidValues(t *testing.T) {
	dir := t.TempDir()
	cfg, err := parseRuntimeConfig([]string{"-data-dir", dir, "-token", "tok"}, envLookupFromMap(nil))
	if err != nil {
		t.Fatalf("default port config failed: %v", err)
	}
	if cfg.Port != 0 {
		t.Fatalf("expected default port 0, got %d", cfg.Port)
	}

	invalidCases := [][]string{
		{"-data-dir", dir, "-token", "tok", "-port", "80"},
		{"-data-dir", dir, "-token", "tok", "-port", "70000"},
		{"-data-dir", dir, "-token", "tok", "-port", "abc"},
		{"-data-dir", dir, "-token", "tok", "-port", ""},
		{"-data-dir", dir},
		{"-token", "tok"},
	}
	for _, args := range invalidCases {
		if _, err := parseRuntimeConfig(args, envLookupFromMap(nil)); err == nil {
			t.Fatalf("expected args %v to fail", args)
		}
	}

	if _, err := parseRuntimeConfig([]string{"-data-dir", dir, "-token", "tok"}, envLookupFromMap(map[string]string{
		envPort: "500",
	})); err == nil || !strings.Contains(err.Error(), envPort) {
		t.Fatalf("expected invalid env port error, got %v", err)
	}
}

func TestParseRuntimeConfigHelpReturnsFlagErrHelp(t *testing.T) {
	_, err := parseRuntimeConfig([]string{"--help"}, envLookupFromMap(nil))
	if !errors.Is(err, flag.ErrHelp) {
		t.Fatalf("expected flag.ErrHelp for --help, got %v", err)
	}
}
