import hudson.security.FullControlOnceLoggedInAuthorizationStrategy
import hudson.security.HudsonPrivateSecurityRealm
import hudson.security.SecurityRealm
import jenkins.model.Jenkins

def jenkins = Jenkins.get()
def realm = jenkins.getSecurityRealm()
if (jenkins.getSecurityRealm() == SecurityRealm.NO_AUTHENTICATION) {
    realm = new HudsonPrivateSecurityRealm(false)
    def authorization = new FullControlOnceLoggedInAuthorizationStrategy()
    authorization.setAllowAnonymousRead(false)
    jenkins.setSecurityRealm(realm)
    jenkins.setAuthorizationStrategy(authorization)
    jenkins.setNumExecutors(0)
    jenkins.setSlaveAgentPort(-1)
    jenkins.save()
}

if (realm instanceof HudsonPrivateSecurityRealm && realm.getAllUsers().empty) {
    def password = System.getenv('R5_JENKINS_ADMIN_PASSWORD')
    if (!password || password.size() < 32) {
        throw new IllegalStateException('Missing Jenkins bootstrap password')
    }
    realm.createAccount('r5-admin', password)
    jenkins.save()
}
