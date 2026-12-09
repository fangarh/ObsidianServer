import hudson.model.ChoiceParameterDefinition
import hudson.model.FreeStyleProject
import hudson.model.ParametersDefinitionProperty
import hudson.model.StringParameterDefinition
import hudson.tasks.ArtifactArchiver
import hudson.tasks.Shell
import jenkins.model.Jenkins
import jenkins.model.JenkinsLocationConfiguration

def jenkins = Jenkins.get()
def isolated = System.getenv('R5_DISPOSABLE_EXECUTOR') == '1'
def rootUrl = System.getenv('R5_JENKINS_ROOT_URL')
if (rootUrl) JenkinsLocationConfiguration.get().setUrl(rootUrl)
if (!isolated && System.getenv('R5_PRODUCT_LABEL') == System.getenv('R5_ANALYSIS_LABEL')) {
    throw new IllegalStateException('Configure distinct product and analysis executor labels')
}
def settings = [
    ['obsidian-product', 'product', 'PRODUCT_SHA', 'out/product-*,out/*-readiness.log', 'R5_PRODUCT_LABEL'],
    ['obsidian-analysis', 'analysis', 'ANALYSIS_SHA', 'out/registration.json', 'R5_ANALYSIS_LABEL'],
    ['obsidian-pr-review', 'pr-review', 'PR_HEAD_SHA', 'out/review/*', 'R5_ANALYSIS_LABEL']
]
for (entry in settings) {
    def (name, script, parameter, artifacts, labelVariable) = entry
    if (jenkins.getItem(name) != null) continue
    def label = System.getenv(labelVariable)
    if (!isolated && !label) throw new IllegalStateException("Missing executor label for " + name)
    def job = jenkins.createProject(FreeStyleProject, name)
    if (label) job.setAssignedLabel(jenkins.getLabel(label))
    job.setConcurrentBuild(false)
    def parameters = [new StringParameterDefinition(parameter, '', 'Full approved Git commit SHA')]
    if (script == 'analysis') {
        parameters.add(new ChoiceParameterDefinition('ANALYSIS_MODE', ['bootstrap', 'refresh'] as String[], 'Analysis mode'))
    }
    if (script == 'pr-review') {
        parameters.add(new StringParameterDefinition('PR_NUMBER', '', 'Gitea pull request number'))
        parameters.add(new StringParameterDefinition('PR_BASE_SHA', '', 'Full target branch Git SHA from Gitea'))
    }
    job.addProperty(new ParametersDefinitionProperty(parameters))
    job.getBuildersList().add(new Shell('#!/usr/bin/env bash\nset -euo pipefail\nexec bash "$R5_JOB_SCRIPTS/' + script + '.sh"'))
    job.getPublishersList().add(new ArtifactArchiver(artifacts))
    job.save()
}
if (isolated) {
    jenkins.setNumExecutors(1)
    jenkins.save()
}
