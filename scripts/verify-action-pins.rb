# frozen_string_literal: true

require "yaml"
require "open3"

# Local runs also catch accidental reuse of one project's SHA in another project.
repositories = {}
actions = {}
Dir[".github/workflows/*.{yml,yaml}"].sort.each do |path|
  YAML.safe_load(File.read(path), aliases: true).fetch("jobs").each_value do |job|
    [job, *job.fetch("steps", [])].each do |step|
      ref = step["uses"]
      next if !ref || ref.start_with?("./")

      name, sha = ref.split("@", 2)
      parts = name.split("/")
      unless parts.length >= 2 && parts.all? { |p| p.match?(/\A[\w.-]+\z/) && !%w[. ..].include?(p) } &&
             sha&.match?(/\A[0-9a-f]{40}\z/)
        abort "#{path}: invalid or unpinned Action #{ref}"
      end
      repo = parts.shift(2).join("/")
      other = repositories[sha]
      abort "#{path}: #{repo} shares #{sha} with #{other}" if other && other != repo

      repositories[sha] = repo
      actions[ref] = [repo, parts, sha]
    end
  end
end

if ARGV.include?("--online")
  actions.each do |ref, (repo, parts, sha)|
    # Resolve the actual manifest at this path, including sub-actions like CodeQL.
    files = parts.first == ".github" ? [parts] : %w[action.yml action.yaml].map { |f| parts + [f] }
    ok = files.any? do |file|
      endpoint = "repos/#{repo}/contents/#{file.join('/')}?ref=#{sha}"
      output, error, status = Open3.capture3("gh", "api", endpoint, "--jq", ".type")
      abort "#{ref}: #{error}" if !status.success? && !error.include?("HTTP 404")
      status.success? && output.strip == "file"
    end
    abort "#{ref}: GitHub could not resolve the manifest" unless ok
  end
end

puts "Checked #{actions.size} distinct Action references (#{ARGV.include?('--online') ? 'GitHub' : 'local'})."
