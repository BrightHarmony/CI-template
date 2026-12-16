# frozen_string_literal: true

require "json"
require "minitest/autorun"
require "open3"
require "yaml"
require "tmpdir"

class WorkflowTest < Minitest::Test
  def steps(name, job)
    YAML.safe_load(File.read(".github/workflows/#{name}.yml")).fetch("jobs").fetch(job).fetch("steps")
  end

  def review(author, reviews = [])
    pr = {number: 7, user: {id: 1, type: "User", login: author}, head: {sha: "current"}}
    # Execute the actual inline workflow with fixture data instead of GitHub API calls.
    mock = <<~'RUBY'
      require "json"
      require "open3"
      def Open3.capture3(*args)
        route = args[2]
        data = if route.include?("/reviews?")
                 [JSON.parse(ENV.fetch("REVIEWS"))]
               else
                 {role_name: route.split("/")[-2]}
               end
        [JSON.generate(data), "", Struct.new(:success?).new(true)]
      end
    RUBY
    env = {"GITHUB_REPOSITORY" => "org/project", "GITHUB_EVENT_PATH" => "/dev/stdin",
           "REVIEWS" => JSON.generate(reviews)}
    code = steps("maintainer-review", "review").first.fetch("run")
    out, err, status = Open3.capture3(env, "ruby", "-e", mock + code, stdin_data: JSON.generate(pull_request: pr))
    status.success? ? out : err
  end

  def vote(role, state = "APPROVED", commit = "current", id = 2)
    {user: {id: id, type: "User", login: role}, state: state, commit_id: commit}
  end

  def test_review_policy
    assert_match(/Admin author/, review("admin"))
    assert_match(/Awaiting/, review("maintain"))
    assert_match(/Awaiting/, review("write", [vote("write")]))
    assert_match(/Awaiting/, review("write", [vote("admin", "APPROVED", "old")]))
    assert_match(/Awaiting/, review("maintain", [vote("maintain", "APPROVED", "current", 1)]))
    assert_match(/Awaiting/, review("write", [vote("maintain"), vote("maintain", "DISMISSED")]))
    assert_match(/Resolve/, review("write", [vote("admin"), vote("admin", "CHANGES_REQUESTED")]))
    %w[admin maintain].each { |r| assert_match(/Current commit approved/, review("write", [vote(r)])) }
  end

  def test_ai_review_contract
    %w[ai-review ai-review-reply].each do |name|
      workflow = YAML.safe_load(File.read(".github/workflows/#{name}.yml"))
      example = YAML.safe_load(File.read("examples/consumer-#{name}.yml"))
      call = example.fetch("jobs").values.first
      assert_equal "BrightHarmony/CI-template/.github/workflows/#{name}.yml@PINNED_TEMPLATE_SHA", call.fetch("uses")
      assert_equal ["workflow_call"], workflow.fetch("on").keys
      assert_equal({"contents" => "read", "pull-requests" => "write"}, workflow.fetch("permissions"))
      assert_equal workflow.fetch("permissions"), example.fetch("permissions")
      assert_equal %w[LLM_API_KEY LLM_API_URL LLM_MODEL], call.fetch("secrets").keys.sort
      assert_equal call.fetch("secrets").keys.sort, workflow.dig("on", "workflow_call", "secrets").keys.sort
      job = workflow.fetch("jobs").values.first
      assert_includes job.fetch("if"), "github.event.pull_request.head.repo.full_name == github.repository"
      checkout = job.fetch("steps").select { |s| s["uses"] }
      assert_equal 1, checkout.size
      assert_equal "BrightHarmony/CI-template", checkout.first.dig("with", "repository")
      assert_includes checkout.first.dig("with", "ref"), "workflow_sha"
      assert_includes checkout.first.dig("with", "sparse-checkout").lines.map(&:strip), ".github/skills/pr-review"
      assert_equal false, checkout.first.dig("with", "persist-credentials")
      model = job.fetch("steps").select { |s| s.fetch("env", {}).key?("LLM_API_KEY") }
      assert_equal 1, model.size
      refute model.first.fetch("env").key?("GH_TOKEN")
    end
  end

  def test_research_diff_and_gate
    flow = YAML.safe_load(File.read("examples/consumer-python-research.yml"))
    assert_nil flow.fetch("on").fetch("pull_request")
    assert_equal "contents", flow.fetch("permissions").keys.fetch(0)
    assert_equal "read", flow.dig("permissions", "contents")
    check = flow.dig("jobs", "checks")
    assert_equal "BrightHarmony/CI-template/.github/workflows/ci-research.yml@PINNED_TEMPLATE_SHA", check["uses"]
    workflow = YAML.safe_load(File.read(".github/workflows/ci-research.yml"))
    inputs = workflow.dig("on", "workflow_call", "inputs")
    assert_equal [], check["with"].keys - inputs.keys
    assert_equal [], inputs.select { |_, v| v["required"] }.keys - check["with"].keys
    assert_equal false, steps("ci-research", "research").first.dig("with", "persist-credentials")
    guard = flow.dig("jobs", "gate")
    assert_equal "checks", guard["needs"]
    assert_includes guard["if"], "always()"
    %w[success skipped cancelled failure].each do |result|
      assert_equal result == "success", Open3.capture3({"RESULT" => result}, "bash", "-c", guard["steps"][0]["run"]).last.success?
    end
    classify = steps("ci-research", "research").find { |s| s["id"] == "scope" }.fetch("run")
    Dir.mktmpdir do |dir|
      env = {"GITHUB_OUTPUT" => File.join(dir, "output"), "GITHUB_ENV" => File.join(dir, "env"),
             "GITHUB_STEP_SUMMARY" => File::NULL, "GITHUB_EVENT_NAME" => "pull_request"}
      git = lambda do |*args|
        out, err, status = Open3.capture3("git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *args, chdir: dir)
        assert status.success?, err
        out.strip
      end
      git.call("init", "-q")
      git.call("commit", "--allow-empty", "-qm", "base")
      env["EVENT_BASE"] = git.call("rev-parse", "HEAD")
      [["examples/笔记.md", %w[false false false]], ["src/lib.py", %w[true false false]],
       ["web/app.ts", %w[false true false]], ["deploy/Dockerfile", %w[false false true]]].each do |path, flags|
        FileUtils.mkdir_p(File.dirname(File.join(dir, path)))
        File.write(File.join(dir, path), "fixture")
        git.call("add", ".")
        git.call("commit", "-qm", "change")
        _, err, status = Open3.capture3(env, "bash", "-c", classify, chdir: dir)
        assert status.success?, err
        assert_equal flags, File.readlines(env["GITHUB_OUTPUT"], chomp: true).last(3).map { |x| x.split("=").last }
        env["EVENT_BASE"] = git.call("rev-parse", "HEAD")
      end
      env["EVENT_BASE"] = "0" * 40
      refute Open3.capture3(env, "bash", "-c", classify, chdir: dir).last.success?
    end
  end

  def test_cpp_caller_permissions
    example = YAML.safe_load(File.read("examples/consumer-cpp.yml"))
    %w[cpp security].each do |job|
      caller = example.fetch("jobs").fetch(job)
      path = caller.fetch("uses").split("@").first.split("/", 3).last
      callee = YAML.safe_load(File.read(path))
      assert_equal callee.fetch("permissions"), caller.fetch("permissions", example.fetch("permissions"))
    end
  end

  def test_cpp_ctest_reports_and_gate
    check = steps("ci-cpp", "build").last.fetch("run")
    Dir.mktmpdir do |dir|
      env = {"RUNNER_TEMP" => dir, "PRESET" => "dev", "EXCLUDE" => "^db[.]",
             "REQUIRED_TESTS" => "fixture.check"}
      # Verify the flags and report checks in the actual workflow step.
      mock = <<~'SH'
        ctest() {
          [[ " $* " == *" --no-tests=error "* && " $* " == *' -E ^db[.] '* ]] || return 2
          [[ "$FAIL" != 1 ]] || return 1
          echo "<testsuite>$CASES</testsuite>" > "$RUNNER_TEMP/ctest.xml"
        }
      SH
      good = '<testcase name="fixture.check" status="run"/>'
      check_cases = lambda do |cases, fail = "0"|
        Open3.capture3(env.merge("CASES" => cases, "FAIL" => fail), "bash", "-c", mock + check).last.success?
      end
      assert check_cases.call(good)
      refute check_cases.call(good, "1")
      refute check_cases.call("")
      refute check_cases.call(good.sub("fixture.check", "other"))
      refute check_cases.call(good + '<testcase name="other" status="notrun"><skipped/></testcase>')
    end
    gate = steps("ci-cpp", "ci-gate").first.fetch("run")
    %w[success cancelled skipped failure].each do |result|
      env = {"GITHUB_OUTPUT" => File::NULL, "RESULT" => result}
      assert_equal result == "success", Open3.capture3(env, "bash", "-c", gate).last.success?
    end
  end

  def test_publish_order_and_platform
    publish = steps("publish-container", "publish")
    scan = publish.index { |s| s["uses"].to_s.start_with?("aquasecurity/trivy-action@") }
    login = publish.index { |s| s["uses"].to_s.start_with?("docker/login-action@") }
    assert_operator scan, :<, login
    assert_operator login, :<, publish.index { |s| s["id"] == "image" }
    env = {"GITHUB_EVENT_NAME" => "push", "GITHUB_REF" => "refs/heads/main", "PLATFORM" => "linux/amd64"}
    check = ->(opts) { Open3.capture3(env.merge(opts), "bash", "-c", publish.first.fetch("run")).last.success? }
    assert check.call({})
    refute check.call("GITHUB_REF" => "refs/heads/feature")
    refute check.call("PLATFORM" => "linux/amd64,linux/arm64")
  end

  def promote(tag, overrides = {})
    env = {"RELEASE_TAG" => tag, "IMAGE" => "ghcr.io/Org/App", "PUBLISH_LATEST" => "true",
           "SOURCE_SHA" => "a" * 40, "GITHUB_REPOSITORY" => "Org/App", "GITHUB_OUTPUT" => File::NULL,
           "PUBLISHER" => "org/project/.github/workflows/publish-container.yml",
           "DIGEST" => "sha256:" + "b" * 64, "VERIFIED" => "yes"}
    mock = <<~'SH'
      gh() { [[ "$1 $2" == "attestation verify" && "$VERIFIED" == yes ]]; }
      docker() {
        case "$3" in
          inspect) echo "$DIGEST" ;;
          create) echo "CREATE $*" ;;
          *) exit 2 ;;
        esac
      }
    SH
    code = steps("release-container", "release").find { |s| s["id"] == "promote" }.fetch("run")
    Open3.capture3(env.merge(overrides), "bash", "-c", mock + code)
  end

  def test_release_requires_success_on_main
    guard = steps("release-container", "release").first.fetch("run")
    env = {"GITHUB_EVENT_NAME" => "push", "GITHUB_REF" => "refs/tags/v1.2.3",
           "GITHUB_REPOSITORY" => "org/app", "GITHUB_SHA" => "a" * 40, "PUBLISHER" => "org/publisher",
           "COMPARE" => "ahead", "RUNS" => '[{"workflow_runs":[{"referenced_workflows":[{"path":"org/publisher@sha"}]}]}]'}
    mock = <<~'SH'
      gh() {
        case "$2" in
          */compare/*...main) echo "$COMPARE" ;;
          */actions/runs*head_sha=*"branch=main&event=push&status=success"*) echo "$RUNS" ;;
          *) return 1 ;;
        esac
      }
    SH
    check = ->(opts) { Open3.capture3(env.merge(opts), "bash", "-c", mock + guard).last.success? }
    assert check.call({})
    assert check.call("COMPARE" => "identical")
    refute check.call("COMPARE" => "diverged")
    refute check.call("GITHUB_REF" => "refs/heads/v1.2.3")
    refute check.call("RUNS" => '[{"workflow_runs":[]}]')
    refute check.call("PUBLISHER" => "other/workflow")
  end

  def test_promote_only_verified_digests
    out, err, status = promote("v1.2.3")
    assert status.success?, err
    assert_includes out, "ghcr.io/org/app@sha256:" + "b" * 64
    %w[1.2.3 1.2 1 latest].each { |t| assert_includes out, "--tag ghcr.io/org/app:#{t} " }
    out, err, status = promote("v1.2.3-rc.1")
    assert status.success?, err
    assert_equal 1, out.scan("--tag ").size
    refute_includes out, ":latest"
    [["bad", {}], ["v1.2.3", {"DIGEST" => ""}], ["v1.2.3", {"VERIFIED" => "no"}]].each do |tag, opts|
      out, _, status = promote(tag, opts)
      refute status.success?
      refute_includes out, "CREATE"
    end
  end
end
